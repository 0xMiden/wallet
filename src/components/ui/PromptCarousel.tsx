import React, {
  Children,
  FC,
  isValidElement,
  Key,
  ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState
} from 'react';

import classNames from 'clsx';
import { animate, motion, PanInfo, useMotionValue, useReducedMotion } from 'framer-motion';

import { durations, easings, springs } from 'lib/animation';
import { cancelSpring, playKeyframes, playSpring } from 'lib/animation/compositor';
import { hapticSelection } from 'lib/mobile/haptics';

import { PromptSlideActiveContext, PromptSlideDismissContext } from './prompt-slide-active';

export interface PromptCarouselProps {
  /**
   * Each child becomes a slide. Falsy children (e.g. a banner component that
   * returns `null` when not applicable) are filtered out — pass a static list
   * of all possible prompts and let each decide whether to render.
   */
  children: ReactNode;
  className?: string;
}

const COMMIT_THRESHOLD = 0.3;
const VELOCITY_PROJECTION_MS = 300;
const SLIDE_GAP_PX = 12;
/** The room between the cards and their dots: `mt-2`. */
const DOTS_GAP_PX = 8;
const FADE_MS = durations.fast * 1000;
/** The room closes once the card is mostly gone. */
const CLOSE_AFTER_MS = 120;
/** Long enough for the card, the track and the room to come to rest. */
const LEAVE_MS = 600;

/** A dismissed card on its way out: kept as it was last drawn, in its own place, until it has left. */
interface LeavingSlide {
  key: Key;
  node: ReactNode;
  index: number;
  hadFocus: boolean;
}

/** Closes `el` and the `gap` beside it, so what is below slides up into the room. */
function closeRoom(el: HTMLElement, gapSide: 'marginTop' | 'marginBottom', gap: number, openGap: number): void {
  const height = el.offsetHeight;
  el.style.overflow = 'hidden';
  playSpring(
    el,
    springs.standard,
    height,
    0,
    value => {
      const open = height ? value / height : 0;
      return { height: `${Math.max(0, value)}px`, [gapSide]: `${openGap - gap * (1 - open)}px` };
    },
    'px'
  );
}

function clearLeave(el: HTMLElement | null): void {
  if (!el) return;
  cancelSpring(el);
  for (const property of ['height', 'margin-top', 'margin-bottom', 'overflow', 'opacity', 'transform']) {
    el.style.removeProperty(property);
  }
}

// The one name of a slide, for React's reconciliation and for the selection alike.
const slideKey = (slide: ReactNode, index: number): Key =>
  isValidElement(slide) && slide.key !== null ? slide.key : index;

/**
 * Horizontal carousel that wraps a list of prompts with optional drag-paging
 * and dot indicators. Behavior collapses gracefully:
 *  - 0 visible prompts → renders nothing
 *  - 1 visible prompt  → no dots, no drag, no gesture claim
 *  - 2+ visible        → draggable track + dot row
 * Every count renders through the same tree, with each slide keyed by its own key,
 * so a slide never remounts when a sibling appears or disappears: a card that swaps
 * its content in the same render keeps its DOM, and the user's focus in it.
 * A card the user dismisses fades before its room closes, or before the next card slides in. One the app removes
 * goes at once.
 */
export const PromptCarousel: FC<PromptCarouselProps> = ({ children, className }) => {
  const reduceMotion = useReducedMotion();
  const [leaving, setLeaving] = useState<LeavingSlide | null>(null);
  const present = Children.toArray(children).filter(Boolean);
  const slides =
    leaving && !present.some((slide, i) => slideKey(slide, i) === leaving.key)
      ? [...present.slice(0, leaving.index), leaving.node, ...present.slice(leaving.index)]
      : present;
  const slideKeys = slides.map(slideKey);
  const stayingKeys = slideKeys.filter(key => key !== leaving?.key);
  const paging = stayingKeys.length > 1;
  const rootRef = useRef<HTMLDivElement>(null);
  const dotsRef = useRef<HTMLDivElement>(null);
  const slideEls = useRef(new Map<Key, HTMLDivElement>());
  // Held as state (callback ref) rather than a plain ref: the track div does not
  // exist while there are no slides, so setup effects must re-run when it mounts;
  // with a plain ref and [] deps they would observe null forever.
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const suppressClickRef = useRef(false);
  const releaseClickTimerRef = useRef<number | null>(null);
  const x = useMotionValue(0);
  const [width, setWidth] = useState(0);
  // What is on stage, by key, so a sibling appearing or disappearing before it moves its
  // position, not the choice. A page (a dot, a drag, or focus moving into a slide off stage)
  // lasts while its slide exists; focus inside the slide on stage holds it only while focus
  // stays in the carousel. With neither, the first slide shows, so a prompt that arrives
  // ahead of the others (they come in priority order) takes the stage.
  const [pageKey, setPageKey] = useState<Key | null>(null);
  const [focusKey, setFocusKey] = useState<Key | null>(null);
  // Set when the user pages, so only that move springs; a slide-list change places
  // the track at once, before paint, instead of sliding the selected card away.
  // Placing uses jump, not set: set leaves a running spring (a drag's snap-back) to
  // pull the track back to the old offset.
  const pagedRef = useRef(false);

  // Computed inline so a slide disappearing mid-flight (e.g. ActivateHotKeyBanner
  // returning null once the rotation lands) never leaves the track translated
  // off-screen waiting for the effect below to catch up.
  const pageIndex = pageKey === null ? -1 : slideKeys.indexOf(pageKey);
  const focusIndex = focusKey === null ? -1 : slideKeys.indexOf(focusKey);
  const activeIndex = pageIndex >= 0 ? pageIndex : Math.max(0, focusIndex);

  // A choice whose slide has gone is dropped, so the slide coming back later does not take
  // the stage again. Only the key seen here is cleared: a newer choice queued meanwhile stays.
  useEffect(() => {
    if (pageKey !== null && pageIndex < 0) setPageKey(current => (current === pageKey ? null : current));
    if (focusKey !== null && focusIndex < 0) setFocusKey(current => (current === focusKey ? null : current));
  }, [focusIndex, focusKey, pageIndex, pageKey]);

  const selectSlide = (i: number) => {
    pagedRef.current = true;
    setPageKey(slideKeys[i] ?? null);
  };

  const dismissSlide = (i: number, dismiss: () => void) => {
    const key = slideKeys[i];
    // A second dismissal does not wait for the first to finish leaving.
    if (reduceMotion || leaving || key === undefined || i !== activeIndex) {
      setLeaving(null);
      dismiss();
      return;
    }
    const nextIndex = i + 1 < slides.length ? i + 1 : i - 1;
    const hadFocus = slideEls.current.get(key)?.contains(document.activeElement) ?? false;
    setLeaving({ key, node: slides[i], index: i, hadFocus });
    if (nextIndex >= 0) selectSlide(nextIndex);
    dismiss();
  };

  const firstStayingKey = stayingKeys[0] ?? null;
  const nextKey = slideKeys[activeIndex] ?? null;
  const leaveRef = useRef({ firstStayingKey, nextKey, paging, stayingCount: stayingKeys.length });
  leaveRef.current = { firstStayingKey, nextKey, paging, stayingCount: stayingKeys.length };

  useLayoutEffect(() => {
    if (!leaving) return;
    const root = rootRef.current;
    const dots = dotsRef.current;
    const slide = slideEls.current.get(leaving.key) ?? null;
    const { nextKey: next } = leaveRef.current;
    const last = next === leaving.key;
    if (slide) {
      playKeyframes(
        slide,
        [
          { opacity: 1, transform: 'scale(1)', easing: `cubic-bezier(${easings.easeOutCubic.join(',')})` },
          { opacity: 0, transform: 'scale(0.96)' }
        ],
        FADE_MS,
        { opacity: 0, transform: 'scale(0.96)' }
      );
    }
    if (leaving.hadFocus && !last && next !== null) {
      slideEls.current.get(next)?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
    }
    const closing = window.setTimeout(() => {
      const current = leaveRef.current;
      if (current.stayingCount === 0 && current.nextKey === leaving.key && root) {
        const gap = root.parentElement ? parseFloat(getComputedStyle(root.parentElement).rowGap) || 0 : 0;
        closeRoom(root, 'marginBottom', gap, 0);
      } else if (!current.paging && dots) {
        closeRoom(dots, 'marginTop', DOTS_GAP_PX, DOTS_GAP_PX);
      }
    }, CLOSE_AFTER_MS);
    const done = window.setTimeout(() => {
      setLeaving(null);
      // Back on the first card, nothing is chosen: a prompt that arrives ahead can take the stage again.
      setPageKey(current => (current === leaveRef.current.firstStayingKey ? null : current));
    }, LEAVE_MS);
    return () => {
      window.clearTimeout(closing);
      window.clearTimeout(done);
      [root, dots, slide].forEach(clearLeave);
    };
  }, [leaving]);

  // Focus moving into a slide off stage pages to it; focus inside the slide on stage keeps it
  // there while focus stays in the carousel, so a prompt arriving ahead does not push it away.
  const handleSlideFocus = (i: number) => {
    if (i !== activeIndex) selectSlide(i);
    else setFocusKey(slideKeys[i] ?? null);
  };

  useLayoutEffect(() => {
    if (!container) return;
    setWidth(container.clientWidth);
  }, [container]);

  useEffect(() => {
    if (!container) return;
    const ro = new ResizeObserver(entries => {
      const w = entries[0]?.contentRect.width ?? 0;
      if (w > 0) setWidth(w);
    });
    ro.observe(container);
    return () => ro.disconnect();
  }, [container]);

  useEffect(
    () => () => {
      if (releaseClickTimerRef.current !== null) window.clearTimeout(releaseClickTimerRef.current);
    },
    []
  );

  // Each slide occupies `width` px followed by a SLIDE_GAP_PX gutter, so
  // paging steps by width + gap rather than width alone.
  const step = width + SLIDE_GAP_PX;

  // Runs on `paging` too: a slide-list change that turns drag off without moving the
  // selection (the other slide going mid-drag) must still settle the track.
  useLayoutEffect(() => {
    const paged = pagedRef.current;
    pagedRef.current = false;
    if (!width) {
      const fallbackWidth = container?.clientWidth ?? 0;
      x.jump(-activeIndex * (fallbackWidth ? fallbackWidth + SLIDE_GAP_PX : 0));
      return;
    }
    if (!paged) {
      x.jump(-activeIndex * step);
      return;
    }
    const controls = animate(x, -activeIndex * step, springs.standard);
    return () => controls.stop();
  }, [activeIndex, container, paging, step, width, x]);

  const handleDragStart = () => {
    if (releaseClickTimerRef.current !== null) window.clearTimeout(releaseClickTimerRef.current);
    suppressClickRef.current = true;
  };

  const navigableIndices = slideKeys
    .map((key, index) => (key === leaving?.key ? -1 : index))
    .filter(index => index >= 0);
  const handleDragEnd = (_e: unknown, info: PanInfo) => {
    if (width) {
      const projected = info.offset.x + info.velocity.x * (VELOCITY_PROJECTION_MS / 1000);
      const currentPos = navigableIndices.indexOf(activeIndex);
      let nextIdx = activeIndex;
      if (projected < -width * COMMIT_THRESHOLD && currentPos >= 0 && currentPos < navigableIndices.length - 1) {
        nextIdx = navigableIndices[currentPos + 1] ?? activeIndex;
      } else if (projected > width * COMMIT_THRESHOLD && currentPos > 0) {
        nextIdx = navigableIndices[currentPos - 1] ?? activeIndex;
      }
      if (nextIdx !== activeIndex) {
        hapticSelection();
        selectSlide(nextIdx);
      } else {
        animate(x, -activeIndex * step, springs.standard);
      }
    }

    // Browsers may dispatch a click immediately after pointer-up. Keep the
    // guard through that click, then restore normal card/CTA interaction.
    releaseClickTimerRef.current = window.setTimeout(() => {
      suppressClickRef.current = false;
      releaseClickTimerRef.current = null;
    }, 0);
  };

  const handleClickCapture = (event: React.MouseEvent<HTMLDivElement>) => {
    if (!suppressClickRef.current) return;
    event.preventDefault();
    event.stopPropagation();
  };

  const handleDotTap = (i: number) => {
    if (i === activeIndex) return;
    hapticSelection();
    selectSlide(i);
  };

  if (slides.length === 0) return null;

  const maxNavigableIndex = navigableIndices[navigableIndices.length - 1] ?? 0;
  const dragMaxLeft = width ? -maxNavigableIndex * step : 0;

  return (
    <div
      ref={rootRef}
      className={classNames('flex flex-col', className)}
      onBlur={event => {
        if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) {
          setFocusKey(null);
        }
      }}
    >
      <div
        ref={setContainer}
        className={classNames('w-full overflow-hidden', paging && 'touch-pan-y')}
        // `touch-pan-y` is the whole gesture claim: no outer native scroller can take a sideways pan
        // that starts here, so the drag needs no pointer-event plumbing.
        // Only the track's transform moves the slides. A browser scrolls this overflow-hidden
        // viewport to reveal a control focused in a hidden slide, and that offset would add to
        // the page focus moves the track by. (overflow: clip would stop it, but not on iOS 15.)
        onScroll={event => {
          if (event.currentTarget.scrollLeft !== 0) event.currentTarget.scrollLeft = 0;
        }}
      >
        <motion.div
          className="flex items-start"
          style={{ x, gap: SLIDE_GAP_PX }}
          drag={paging ? 'x' : false}
          dragDirectionLock
          dragConstraints={{ left: dragMaxLeft, right: 0 }}
          dragElastic={0.15}
          dragMomentum={false}
          onDragStart={handleDragStart}
          onDragEnd={handleDragEnd}
          onClickCapture={handleClickCapture}
        >
          {slides.map((slide, i) => (
            <div
              key={slideKey(slide, i)}
              ref={el => {
                const key = slideKey(slide, i);
                if (el) slideEls.current.set(key, el);
                else slideEls.current.delete(key);
              }}
              {...(leaving?.key === slideKey(slide, i) ? { inert: '' } : {})}
              className="shrink-0"
              style={{ width: width || '100%' }}
              onFocus={() => handleSlideFocus(i)}
            >
              <PromptSlideDismissContext.Provider value={dismiss => dismissSlide(i, dismiss)}>
                <PromptSlideActiveContext.Provider value={i === activeIndex && leaving?.key !== slideKey(slide, i)}>
                  {slide}
                </PromptSlideActiveContext.Provider>
              </PromptSlideDismissContext.Provider>
            </div>
          ))}
        </motion.div>
      </div>
      {(paging || slides.length > 1) && (
        <div ref={dotsRef} className="mt-2 flex justify-center gap-1.5">
          {slideKeys.map(
            (key, i) =>
              key !== leaving?.key && (
                <button
                  key={key}
                  type="button"
                  onClick={() => handleDotTap(i)}
                  aria-label={`Show prompt ${stayingKeys.indexOf(key) + 1} of ${stayingKeys.length}`}
                  className={classNames(
                    'h-1.5 rounded-full transition-all',
                    // `hairline`, not `fill`: the cards above are `page` with a hairline edge now, and
                    // `fill` on the page behind them was all but invisible in the light theme.
                    i === activeIndex ? 'w-4 bg-accent-primary' : 'w-1.5 bg-hairline'
                  )}
                />
              )
          )}
        </div>
      )}
    </div>
  );
};

export default PromptCarousel;
