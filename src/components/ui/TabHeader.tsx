import React, { FC, ReactNode, createContext, useContext, useEffect, useRef } from 'react';

import { AnimatePresence, motion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { IconName } from 'app/icons/v2';
import { durations, easings, useMotion } from 'lib/animation';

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
   * In-header search. While `open`, the field takes the title's place in the
   * same row, so the page below keeps its position.
   */
  search?: {
    open: boolean;
    value: string;
    onChange: (value: string) => void;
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
 * The search opening out of its button. The field does not move: it sits in the title's slot and
 * the title, on the page's own colour, slides off to the left over it, so the field is uncovered
 * from the right, where the search action is. Closing slides the title back across it.
 *
 * The field must stay put because it takes focus the moment it mounts: a focused field that starts
 * off to one side makes the browser scroll its container to reach it, and the row jumps mid-motion.
 * So the only thing that travels is the title, on `transform` alone, given as a whole string so
 * framer hands it to the compositor: opening search also raises the keyboard and reflows the page.
 */
const searchReveal = {
  /** The title in place, and slid clear of the slot. */
  titleShown: 'translateX(0%)',
  titleAway: 'translateX(-100%)',
  /** The app's soft-out for entering content, under 300ms. */
  openSeconds: durations.normal,
  /** Leaving is quicker than arriving. */
  closeSeconds: durations.fast,
  ease: easings.easeOutCubic
} as const;

const TabHeaderSearchField: FC = () => {
  const search = useContext(TabHeaderSearchContext);
  if (!search) return null;
  return (
    <SearchInput
      size="sm"
      className="w-full"
      focusRing={false}
      value={search.value}
      onChange={search.onChange}
      placeholder={search.placeholder}
      onSubmit={search.onSubmit}
      onEscape={search.onEscape}
      inputMode={search.inputMode}
      data-testid={search['data-testid']}
      autoFocus
    />
  );
};

/**
 * The icon button of a tab root's title row: that `filled` ink control, a 24px glyph on a 44px
 * `fill` circle. The pushed-page back button is `back`, and sheets stay `circle`. Flat, not raised: the
 * raised bubble means "selected" now that the segmented control fills it with the accent tint, and a
 * plain action must not claim it.
 *
 * `active` fills the circle with the accent and turns the glyph white (the search icon while
 * search is open) and sets `aria-pressed`, so this action always reads as a toggle rather than a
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
 * the only thing that sets the row's height. Both branches of the swap are the same 36px box — the
 * title's line box, and the search field at `sm` — so opening search cannot move the rule, the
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

  // The title slides clear of the field and back (`searchReveal`). Each transition collapses to
  // an instant swap under reduced motion, which `useMotion` does once, here.
  const revealOpen = useMotion({ duration: searchReveal.openSeconds, ease: searchReveal.ease });
  const revealClose = useMotion({ duration: searchReveal.closeSeconds, ease: searchReveal.ease });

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
        {/* One 36px slot for both, so the swap is height-neutral. Clipped sideways only (`clip`, which
            cannot be scrolled, unlike `hidden`): the title leaves through its left edge, and the
            field's clear button keeps its full height. */}
        <div className="relative h-9 min-w-0 flex-1 overflow-x-clip">
          <AnimatePresence initial={false}>
            {searchOpen && search && (
              <motion.div
                key="search"
                data-testid="tab-header-search"
                className="absolute inset-0"
                // In place from its first frame, under the title. It only fades on the way out,
                // while the title slides back over it.
                initial={{ opacity: 1 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0, transition: revealClose }}
              >
                <TabHeaderSearchField />
              </motion.div>
            )}
          </AnimatePresence>
          <motion.h1
            ref={titleRef}
            tabIndex={focusTitleOnMount ? -1 : undefined}
            data-testid="tab-header-title"
            // On the page's colour, so it covers the field as it crosses it.
            className="absolute inset-0 truncate bg-app-bg text-title-tab text-ink outline-none"
            initial={false}
            animate={{ transform: searchOpen ? searchReveal.titleAway : searchReveal.titleShown }}
            transition={searchOpen ? revealOpen : revealClose}
            // Slid out of view, the title is not there for assistive tech either.
            aria-hidden={searchOpen || undefined}
          >
            {title}
          </motion.h1>
        </div>
      </TabHeaderSearchContext.Provider>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </header>
  );
};

export default TabHeader;
