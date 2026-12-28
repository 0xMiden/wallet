import React, { createContext, FC, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { AnimatePresence, motion, TargetAndTransition, usePresence, useReducedMotion } from 'framer-motion';

import {
  PageActiveContext,
  PageMountedByReturnContext,
  PageOnScreenContext,
  PageRevealedByLayerContext
} from 'app/layouts/page-active';
import { peekSwipeBackHandoff, SwipeBackHandoff } from 'app/layouts/swipe-back-handoff';
import {
  easings,
  pageDissolve,
  pageSlideCovered,
  pageSlideDim,
  reducedMotionTransition,
  usePreset
} from 'lib/animation';
import { isReturningFromWebview } from 'lib/mobile/webview-state';
import { PropsWithChildren } from 'lib/props-with-children';
import { HistoryAction } from 'lib/woozie/history';
import { LocationProvider, LocationState } from 'lib/woozie/location';

interface LayerStack {
  // True while the current page is a slide page (and motion is not reduced). A layer that leaves while
  // this is true stays mounted underneath it, like a navigation stack, so a pop reveals the same
  // instance with its scroll and state intact. It never reads the webview-return hint, which is
  // short-lived: a re-render inside that window must not drop the covered pages.
  retain: boolean;
  // False under reduced motion or just after a webview closed. Read live, so a leaving layer, whose
  // own props are frozen, moves instantly too.
  animated: boolean;
  // The current page fades over the one beneath, which holds still, instead of sliding over it.
  dissolve: boolean;
  // The layer key of the page a return left. A slide page slides out, and no
  // page a return left stays covered under the page it went back to.
  poppedKey: string | null;
  // Keys of every mounted layer, present or retained.
  mounted: Set<string>;
  // The page on screen. An earlier layer of the same page that is still leaving goes at once, so the
  // page is never in the DOM twice.
  pageKey: string;
}

const LayerStackContext = createContext<LayerStack>({
  retain: false,
  animated: true,
  dissolve: false,
  poppedKey: null,
  mounted: new Set(),
  pageKey: ''
});

// How a layer moves while another layer slides over or off it.
// - `still`: no motion. The layer shows or is removed at once.
// - `cover`: a page slides in above this layer. It moves left and dims.
// - `uncover`: a return leaves this slide page. It slides out to the right.
// - `reveal`: a return leaves the slide page above this layer. It comes back from the left.
type LayerMotion = 'still' | 'cover' | 'uncover' | 'reveal';

interface PageLayerProps extends PropsWithChildren {
  pageKey: string;
  layerKey: string;
  location: LocationState;
  slide: boolean;
  dissolve: boolean;
  revealed: boolean;
  returnMount: boolean;
  animated: boolean;
}

// The page beneath a slide page. The slide page itself moves on the `page` preset.
const coveredTarget = pageSlideCovered;

const PageLayer: FC<PageLayerProps> = ({
  pageKey,
  layerKey,
  location,
  slide,
  dissolve,
  revealed,
  returnMount,
  animated,
  children
}) => {
  const [present, remove] = usePresence();
  const {
    retain,
    animated: stackAnimated,
    dissolve: underDissolve,
    poppedKey,
    mounted,
    pageKey: currentPageKey
  } = useContext(LayerStackContext);
  const ref = useRef<HTMLDivElement>(null);
  const page = usePreset('page');
  // A layer that started to slide out keeps sliding out, or goes at once when motion is off. It is off
  // screen, and a later push must not pull it back under the new page.
  const uncovering = useRef(false);
  if (present) uncovering.current = false;
  // Set while a slide page covers this layer; cleared once its way back has finished. A slide page
  // returned to from another slide page is `still`, yet it animates back from the covered offset too.
  const covered = useRef(false);
  // AnimatePresence unmounts leaving layers together, once every one is done, and a covered layer is
  // not done until the slide page above it goes. A layer that has called remove() renders nothing
  // until then, even if a later navigation would make it `cover`: its page content unmounts and it
  // leaves `mounted`. A push can still bring it back while it is held, so it comes back reset.
  const [gone, setGone] = useState(false);
  // Whether a router Pop mounted this layer's content, and whether that mount is a reveal, taken each time the
  // content mounts: at the layer's own mount and when a held layer comes back. A return to a layer that stayed
  // (every close) never changes them.
  const [mountedByReturn, setMountedByReturn] = useState(returnMount);
  const [revealedByLayer, setRevealedByLayer] = useState(returnMount && revealed && animated);
  if (present && gone) {
    covered.current = false;
    setGone(false);
    setMountedByReturn(returnMount);
    setRevealedByLayer(returnMount && revealed && animated);
  }
  // An earlier layer of the page on screen renders nothing, so the page is never in the DOM twice.
  const superseded = !present && pageKey === currentPageKey;

  let layerMotion: LayerMotion = 'still';
  switch (true) {
    case superseded:
      break;
    case present && revealed && animated:
      layerMotion = 'reveal';
      break;
    case !present && slide && (uncovering.current || layerKey === poppedKey):
      layerMotion = stackAnimated ? 'uncover' : 'still';
      break;
    case !present && retain && layerKey !== poppedKey:
      layerMotion = 'cover';
      break;
  }
  if (layerMotion === 'uncover') uncovering.current = true;
  // Under a dissolving page this layer rests in place, so it has no way back to finish.
  if (layerMotion === 'cover') covered.current = !underDissolve;

  // A return an edge swipe committed to carries on from where the finger left both layers. Taken once
  // per return, when it starts, so a re-render mid-return never restarts the motion.
  const prevPoppedRef = useRef<string | null>(poppedKey);
  const newlyPopped = present && poppedKey !== null && poppedKey !== prevPoppedRef.current;
  prevPoppedRef.current = poppedKey;
  const returnHandoff = useRef<SwipeBackHandoff | null | undefined>(undefined);
  const returning =
    layerMotion === 'uncover' ||
    (present && (layerMotion === 'reveal' || covered.current || newlyPopped || returnHandoff.current != null));
  if (!returning) returnHandoff.current = undefined;
  else if (returnHandoff.current === undefined) returnHandoff.current = peekSwipeBackHandoff();
  const handoff = stackAnimated ? returnHandoff.current : null;

  // Fully on screen: off the moment a push starts covering this layer, and after a pop only once
  // its own way back has finished (a covered layer, or a fresh or held one mounted in `reveal`, slide
  // page or not), since the page above is still sliding off until then. Set during render, so the commit that changes
  // `present` never paints a stale value.
  const settled = present && !(animated && (covered.current || layerMotion === 'reveal'));
  const [onScreen, setOnScreen] = useState(settled);
  const [onScreenFor, setOnScreenFor] = useState(present);
  if (onScreenFor !== present) {
    setOnScreenFor(present);
    setOnScreen(settled);
  }

  useLayoutEffect(() => {
    if (gone) return;
    mounted.add(layerKey);
    return () => {
      mounted.delete(layerKey);
    };
  }, [mounted, layerKey, gone]);

  useLayoutEffect(() => {
    ref.current?.toggleAttribute('inert', !present);
  }, [present]);

  // A covered layer stays until the slide page above it goes. An uncovering
  // layer waits for its own slide out. Any other absent layer goes at once.
  useEffect(() => {
    if (present || layerMotion !== 'still') return;
    setGone(true);
    remove?.();
  }, [present, layerMotion, remove]);

  if (gone || superseded) return null;

  let transition = stackAnimated ? page.transition : reducedMotionTransition;
  let dimFrom: number | null = null;
  let initial: false | TargetAndTransition = false;
  let animate = page.animate;
  let dim = 0;
  let zIndex = present ? 2 : 1;
  switch (layerMotion) {
    case 'reveal':
      initial = coveredTarget;
      dim = 0;
      break;
    case 'cover':
      if (underDissolve) break;
      animate = coveredTarget;
      dim = pageSlideDim;
      break;
    case 'uncover':
      // Both ends named: the layer has had no opacity of its own to start from.
      animate = dissolve ? { ...page.animate, opacity: [1, 0] } : page.exit;
      if (dissolve && stackAnimated) transition = pageDissolve;
      zIndex = 3;
      break;
  }
  if (handoff && layerMotion === 'uncover') {
    animate = { transform: [`translateX(${handoff.leavingX}px)`, `translateX(${handoff.leavingEndX}px)`] };
  } else if (handoff && present) {
    animate = {
      transform: [`translateX(${handoff.coveredX}px)`, 'translateX(0px)'],
      transitionEnd: { transform: 'none' }
    };
    dimFrom = handoff.dim;
  }
  if (handoff) {
    // The finger already did most of the travel and is still moving: finish on the sheet curve, which
    // leaves fast and settles softly, rather than the push's symmetric curve from rest.
    transition = { type: 'tween', duration: handoff.duration, ease: easings.sheet };
  }

  return (
    <motion.div
      ref={ref}
      className="relative col-start-1 row-start-1 min-h-0 min-w-0"
      data-page-layer={location.pathname}
      data-page-dissolve={dissolve || undefined}
      aria-hidden={!present || undefined}
      style={{ zIndex, pointerEvents: present ? 'auto' : 'none' }}
      initial={initial}
      animate={animate}
      transition={transition}
      onAnimationComplete={() => {
        if (!present && layerMotion === 'uncover') {
          setGone(true);
          remove?.();
        }
        if (present && !onScreen) {
          covered.current = false;
          setOnScreen(true);
        }
        if (present && returnHandoff.current != null) returnHandoff.current = undefined;
      }}
    >
      <LocationProvider snapshot={location}>
        <PageActiveContext.Provider value={present}>
          <PageOnScreenContext.Provider value={onScreen}>
            <PageMountedByReturnContext.Provider value={mountedByReturn}>
              <PageRevealedByLayerContext.Provider value={revealedByLayer}>
                {children}
              </PageRevealedByLayerContext.Provider>
            </PageMountedByReturnContext.Provider>
          </PageOnScreenContext.Provider>
        </PageActiveContext.Provider>
      </LocationProvider>
      <motion.div
        aria-hidden
        className="absolute inset-0 bg-pure-black pointer-events-none"
        initial={layerMotion === 'reveal' ? { opacity: pageSlideDim } : { opacity: 0 }}
        animate={{ opacity: dimFrom === null ? dim : [dimFrom, dim] }}
        transition={transition}
      />
    </motion.div>
  );
};

interface MobilePageLayersProps extends PropsWithChildren {
  location: LocationState;
  pageKey: string;
  slide: boolean;
  /** With `slide`: the page fades over the one beneath instead of sliding over it. */
  dissolve?: boolean;
}

interface PageEntry {
  key: string;
  slide: boolean;
  dissolve: boolean;
  // A return left a slide page for this page, which is a plain page (kept or fresh) or a slide page whose
  // layer was not kept, so its layer comes back from under the page that left.
  revealed: boolean;
  // A router Pop reached this page while its current layer was not mounted, so it mounts fresh: its content
  // never slides in like a push, and fades in unless its layer reveals it. A close always reaches a mounted layer.
  returnMount: boolean;
  // The layer a return left for this one.
  poppedKey: string | null;
  // How many times each page's layer has been retired. Each retire gives the page a new layer key, so a
  // push never revives a retired generation (a page a return left, including one still sliding out, or
  // one a push superseded). A layer that went without being retired (a covered page a release dropped)
  // can still come back through a push while AnimatePresence holds it, and it comes back reset.
  // Whether a navigation is a return is the stack's job.
  pops: Record<string, number>;
  // The pages a push may still return to, from the bottom layer to the page on screen. A page that
  // leaves it keeps its layer, so a router Pop still reveals it; only a push to it opens a new one.
  stack: string[];
}

const layerKeyOf = (pageKey: string, pops: Record<string, number>) => `${pageKey}#${pops[pageKey] ?? 0}`;
const retire = (pops: Record<string, number>, pageKey: string) => ({ ...pops, [pageKey]: (pops[pageKey] ?? 0) + 1 });

const MobilePageLayers: FC<MobilePageLayersProps> = ({ pageKey, slide, dissolve = false, location, children }) => {
  const reduce = useReducedMotion();
  const animated = !reduce && !isReturningFromWebview();
  const mounted = useRef(new Set<string>()).current;
  const [entry, setEntry] = useState<PageEntry>({
    key: pageKey,
    slide,
    dissolve,
    revealed: false,
    returnMount: false,
    poppedKey: null,
    pops: {},
    stack: [pageKey]
  });
  if (entry.key !== pageKey) {
    // A return goes back down the stack: the router popped, or the page is in the stack beneath with its
    // layer still mounted (a close that navigates to it). Only a return plays the Back animation; a push
    // from a slide page to a plain page releases the stack without it.
    const live = mounted.has(layerKeyOf(pageKey, entry.pops));
    const below = entry.stack.slice(0, -1).lastIndexOf(pageKey);
    const returning = location.trigger === HistoryAction.Pop || (live && below >= 0);
    let stack: string[];
    if (returning) stack = below >= 0 ? entry.stack.slice(0, below + 1) : [...entry.stack.slice(0, -1), pageKey];
    else if (!slide) stack = [pageKey];
    else stack = [...(location.trigger === HistoryAction.Replace ? entry.stack.slice(0, -1) : entry.stack), pageKey];
    setEntry({
      key: pageKey,
      slide,
      dissolve,
      // A page that dissolves away leaves the one beneath where it is, with nothing to slide back.
      revealed: returning && entry.slide && !entry.dissolve && (!slide || !live),
      returnMount: returning && !live,
      poppedKey: returning ? layerKeyOf(entry.key, entry.pops) : null,
      // A push to a page outside the stack whose old layer is still mounted opens a new layer.
      pops: returning ? retire(entry.pops, entry.key) : live ? retire(entry.pops, pageKey) : entry.pops,
      stack
    });
  }
  const layerKey = layerKeyOf(pageKey, entry.pops);
  const retain = slide && !reduce;
  const stack = useMemo<LayerStack>(
    () => ({ retain, animated, dissolve, poppedKey: entry.poppedKey, mounted, pageKey }),
    [retain, animated, dissolve, entry.poppedKey, mounted, pageKey]
  );

  return (
    <div className="relative isolate grid h-full w-full overflow-x-clip">
      <LayerStackContext.Provider value={stack}>
        <AnimatePresence initial={false}>
          <PageLayer
            key={layerKey}
            pageKey={pageKey}
            layerKey={layerKey}
            location={location}
            slide={slide}
            dissolve={dissolve}
            revealed={entry.key === pageKey && entry.revealed}
            returnMount={entry.key === pageKey && entry.returnMount}
            animated={animated}
          >
            {children}
          </PageLayer>
        </AnimatePresence>
      </LayerStackContext.Provider>
    </div>
  );
};

export default MobilePageLayers;
