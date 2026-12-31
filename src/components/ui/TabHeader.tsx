import React, { FC, ReactNode, createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { AnimatePresence, motion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { colorTransitionClass, durations, easings, springs, useMotion } from 'lib/animation';
import { playKeyframes, springKeyframes } from 'lib/animation/compositor';
import { hapticLight } from 'lib/mobile/haptics';
import { isMobile } from 'lib/platform';
import { cn } from 'lib/ui/util';

import { IconButton } from './IconButton';
import { SearchInput } from './SearchInput';

export interface TabHeaderProps {
  title: string;
  /** Optional back button shown to the left of the title for pushed screens reusing `TabHeader` search. */
  onBack?: () => void;
  /** Test id for the optional back button. Defaults to `'page-back'`. */
  backTestId?: string;
  /** Move focus to the title heading on mount when pushed onto the navigation stack. */
  focusTitleOnMount?: boolean;
  /** Extra action buttons rendered on the right of the title. */
  actions?: ReactNode;
  /**
   * In-header search, its button included: the button opens into the field, which takes the title's
   * place in the same row, so the page below keeps its position.
   */
  search?: {
    open: boolean;
    value: string;
    onChange: (value: string) => void;
    /** The button opens the search, and as the field's ✕ closes it. */
    onToggle: () => void;
    /** The button's accessible name, the same open or closed: `aria-pressed` says which. */
    toggleLabel: string;
    /** Test id of the button. */
    toggleTestId?: string;
    placeholder: string;
    /** Enter / the keyboard's go key, e.g. to open a typed URL. */
    onSubmit?: () => void;
    /** Escape, e.g. to close the search. */
    onEscape?: () => void;
    /** `'url'` for a field that also takes a URL (URL keyboard, go key, no autocorrect). */
    inputMode?: 'text' | 'url' | 'search';
    /** Test id of the field's input. */
    'data-testid'?: string;
  };
}

type TabHeaderSearch = NonNullable<TabHeaderProps['search']>;

/**
 * The search's live props, which the field reads here rather than from its element. `AnimatePresence`
 * renders the children it saved in its own state, and when the title's exit finishes it re-renders a
 * saved copy that can carry older props than the latest render: on a busy main thread that copy wiped
 * a URL typed during the exit and handed Enter a stale empty query, so nothing opened.
 */
const TabHeaderSearchContext = createContext<TabHeaderSearch | undefined>(undefined);

/**
 * The search button opening into the field, and folding back into the button. One pill does both: at rest only its
 * left 44px show, which is the button, and opening slides it left across the slot, its glyph with it. So the
 * magnifier the user tapped is the field's own, and nothing is drawn twice.
 *
 * Only the pill travels, on `transform` alone (compositor work: opening search also raises the keyboard and reflows
 * the page). The input sits still where it ends up, because it takes focus on the way: a focused field that
 * is off to one side makes the browser scroll its container to reach it, and the row jumps mid-motion.
 */
const searchPill = {
  /** The pill stops 22px (half the button) short of the slot's right edge, where the rounded cap begins. */
  closed: 'translateX(calc(100% - 22px))',
  open: 'translateX(0px)',
  /** The title gives way a little to the left as it fades. */
  titleAway: 'translateX(-12px)',
  titleShown: 'translateX(0px)'
} as const;

const TabHeaderSearchField: FC = () => {
  const search = useContext(TabHeaderSearchContext);
  const inputRef = useRef<HTMLInputElement>(null);
  // Raising a phone's keyboard holds the page still for its first frames, which swallowed most of the pill's way
  // across. There the field takes focus as it finishes arriving; with a keyboard at hand it takes it at once, so
  // nothing typed is lost.
  const [arrived, setArrived] = useState(() => !isMobile());
  const fadeIn = useMotion({ duration: durations.fast, delay: durations.exit, ease: easings.easeOutCubic });
  const fadeOut = useMotion({ duration: durations.exit, ease: easings.easeOutCubic });
  if (!search) return null;
  return (
    <motion.div
      data-testid="tab-header-search"
      className="absolute inset-y-0 left-0 right-11"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0, transition: fadeOut }}
      transition={fadeIn}
      onAnimationComplete={() => {
        // The fade of a search closed again before it opened ends here too.
        if (arrived || !search.open) return;
        inputRef.current?.focus();
        setArrived(true);
      }}
    >
      <SearchInput
        bare
        focusRing={false}
        // The hint gives way to the caret on focus, so it is not shown for the moment before.
        className={arrived ? undefined : '[&_input]:placeholder:text-transparent'}
        inputRef={inputRef}
        value={search.value}
        onChange={search.onChange}
        placeholder={search.placeholder}
        onSubmit={search.onSubmit}
        onEscape={search.onEscape}
        inputMode={search.inputMode}
        data-testid={search['data-testid']}
        autoFocus={arrived}
      />
    </motion.div>
  );
};

/**
 * The icon button of a tab root's title row: that `filled` ink control, a 24px glyph on a 44px
 * `fill` circle. The pushed-page back button is `back`, and sheets stay `circle`. Flat, not raised: the
 * raised bubble means "selected" now that the segmented control fills it with the accent tint, and a
 * plain action must not claim it.
 *
 * `active` fills the circle with the accent and turns the glyph white (an action whose menu is open) and sets `aria-pressed`, so this action always reads as a toggle rather than a
 * one-shot button. 44px inside the 56px row, so it can never set the row's height.
 */
export const TabHeaderAction = React.forwardRef<
  HTMLButtonElement,
  {
    label: string;
    icon: IconName;
    active?: boolean;
    onClick: () => void;
    'data-testid'?: string;
  }
  // Forwards its ref so an action that opens a `Popover` can be the panel's anchor - that is
  // what the panel measures its position from and hands focus back to when it closes.
>(function TabHeaderAction({ label, icon, active = false, onClick, 'data-testid': dataTestId }, ref) {
  return (
    <IconButton
      ref={ref}
      icon={icon}
      label={label}
      appearance="filled"
      active={active}
      onClick={onClick}
      data-testid={dataTestId}
    />
  );
});

/**
 * The title row of a top-level tab page: page title on the left, any `actions` on the right. The
 * divider under it belongs to `TabRootHeader`, which is the only thing that renders this row —
 * that is what keeps one treatment across Predictions, Explore and Settings.
 *
 * 56px, not the 60px of a pushed page's header: 56 plus the 4px rule under it is 60, which is what
 * Home's `SegmentedActionBar` and rule occupy (4 + 48px segments + 4 + 4px rule), so the content line
 * does not move as tabs change. The title itself stays 28px.
 *
 * That 56px is fixed and has NO vertical padding for a child to argue with: the row's height is
 * the only thing that sets the row's height. The title and the search share one 44px slot, so opening search cannot move the rule, the
 * filter row or anything under them by a pixel, whatever the field is later restyled to.
 *
 * The settings gear that used to live here is gone — Settings is a primary
 * bottom-nav destination now, so a gear on the very screens that show that
 * tab was a duplicate affordance.
 */
export const TabHeader: FC<TabHeaderProps> = ({
  title,
  onBack,
  backTestId = 'page-back',
  focusTitleOnMount = false,
  actions,
  search
}) => {
  const { t } = useTranslation();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const searchOpen = search?.open === true;

  useEffect(() => {
    if (focusTitleOnMount) titleRef.current?.focus();
  }, [focusTitleOnMount]);

  // Each transition collapses to an instant swap under reduced motion, which `useMotion` does once, here.
  const slide = useMotion(springs.settle);
  const fadeIn = useMotion({ duration: durations.fast, delay: durations.exit, ease: easings.easeOutCubic });
  const fadeOut = useMotion({ duration: durations.exit, ease: easings.easeOutCubic });
  const pillRef = useRef<HTMLDivElement>(null);
  const slideRef = useRef(slide);
  slideRef.current = slide;
  // Played on the compositor, from wherever the pill is drawn: the keyboard comes up before the spring has settled,
  // and a pill moved from the main thread stopped short until it was up.
  useLayoutEffect(() => {
    const pill = pillRef.current;
    if (!pill) return;
    const rest = searchOpen ? searchPill.open : searchPill.closed;
    const from = pill.getBoundingClientRect().left;
    playKeyframes(pill, null, 0, { transform: rest });
    const distance = from - pill.getBoundingClientRect().left;
    // On mount it is simply put in its place.
    if (!pill.dataset.placed) {
      pill.dataset.placed = 'true';
      return;
    }
    const flight = springKeyframes(
      slideRef.current,
      distance,
      0,
      offset => ({ transform: `${rest} translateX(${offset}px)` }),
      'px'
    );
    if (flight) playKeyframes(pill, flight.keyframes, flight.duration, { transform: rest });
  }, [searchOpen]);
  const pillColors = searchOpen ? 'border-hairline bg-page' : 'border-transparent bg-fill';

  return (
    <header className="shrink-0 px-4 flex h-14 items-center justify-between gap-3">
      {onBack && (
        <IconButton
          icon={IconName.ArrowLeft}
          appearance="back"
          label={t('back')}
          onClick={onBack}
          data-testid={backTestId}
        />
      )}
      <TabHeaderSearchContext.Provider value={search}>
        {/* One 44px slot for both, so the swap is height-neutral. */}
        <div className="relative h-11 min-w-0 flex-1">
          <motion.h1
            ref={titleRef}
            tabIndex={focusTitleOnMount ? -1 : undefined}
            data-testid="tab-header-title"
            className={cn(
              'absolute inset-y-1 left-0 truncate text-title-tab text-ink outline-none',
              search ? 'right-14' : 'right-0'
            )}
            initial={false}
            animate={{
              opacity: searchOpen ? 0 : 1,
              transform: searchOpen ? searchPill.titleAway : searchPill.titleShown
            }}
            transition={{ ...slide, opacity: searchOpen ? fadeOut : fadeIn }}
            // Out of view, the title is not there for assistive tech either.
            aria-hidden={searchOpen || undefined}
          >
            {title}
          </motion.h1>
          {search && (
            <>
              {/* Clipped to the field's own shape (`clip`, which cannot be scrolled, unlike `hidden`), so the part of
                  the pill still past the slot's edge is cut to the same round end. */}
              <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-clip rounded-full">
                <div
                  className={cn(
                    'absolute inset-y-0 right-0 w-5.5 rounded-r-full border border-l-0',
                    colorTransitionClass,
                    pillColors
                  )}
                />
                <div
                  ref={pillRef}
                  data-testid="tab-header-search-pill"
                  className={cn(
                    'absolute inset-y-0 left-0 right-5.5 rounded-l-full border border-r-0',
                    colorTransitionClass,
                    pillColors,
                    searchOpen ? 'text-muted' : 'text-ink'
                  )}
                >
                  <span className="absolute inset-y-0 left-0 flex w-10.75 items-center justify-center">
                    <Icon name={IconName.Search} size="md" fill="currentColor" />
                  </span>
                </div>
              </div>
              <AnimatePresence initial={false}>{searchOpen && <TabHeaderSearchField key="search" />}</AnimatePresence>
              <button
                type="button"
                aria-label={search.toggleLabel}
                aria-pressed={searchOpen}
                data-testid={search.toggleTestId}
                onClick={() => {
                  hapticLight();
                  search.onToggle();
                }}
                className="absolute inset-y-0 right-0 flex w-11 items-center justify-center rounded-full text-muted outline-none focus-visible:ring-2 focus-visible:ring-accent-primary"
              >
                <motion.span
                  aria-hidden="true"
                  className="flex"
                  initial={false}
                  animate={searchOpen ? { opacity: 1, rotate: 0 } : { opacity: 0, rotate: -45 }}
                  transition={{ ...slide, opacity: searchOpen ? fadeIn : fadeOut }}
                >
                  <Icon name={IconName.Close} size="sm" fill="currentColor" />
                </motion.span>
              </button>
            </>
          )}
        </div>
      </TabHeaderSearchContext.Provider>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </header>
  );
};

export default TabHeader;
