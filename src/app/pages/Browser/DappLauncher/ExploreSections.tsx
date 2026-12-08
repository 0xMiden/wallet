/**
 * Renders Explore's catalog sections: each section's `kind` picks its layout, and a
 * chip that leaves nothing to show gets a "Coming soon to Bread" state instead, and a search
 * with no match "No results".
 *
 * Every section rises in with the page's staggered reveal (`useExploreMotion().section`). When a
 * chip changes, sections it hides fade out while the rest close the gap with a layout move on the
 * tab bars' spring, and sections it shows rise in without the stagger.
 */

import React, { type FC, useState } from 'react';

import { AnimatePresence, motion } from 'framer-motion';

import { Icon, IconName } from 'app/icons/v2';
import { EmptyState } from 'components/ui/EmptyState';
import { ListGroup } from 'components/ui/ListGroup';
import { SectionHeader } from 'components/ui/SectionHeader';
import { exploreSectionVariant, useExploreMotion } from 'lib/animation';
import { type ExploreItem, getFaviconUrl, type RecentDapp, type ResolvedExploreSection } from 'lib/dapp-browser';
import { cn } from 'lib/ui/util';

import { AppBanner } from './AppBanner';
import { AppList, AppRow } from './AppRow';
import { FeaturedCard, type FeaturedCardLook } from './FeaturedCard';
import { TileRow } from './TileRow';

/** How a `list` section draws its apps: rows, or stacked brand banners (the Finance chip). */
export type ExploreListStyle = 'rows' | 'banners';

interface SectionBodyProps {
  resolved: ResolvedExploreSection;
  listStyle: ExploreListStyle;
  recents: RecentDapp[];
  headlines: Record<string, string>;
  onOpen: (url: string) => void;
}

/** Several featured cards in one scrolling row, with a dot per card under it. */
const FeaturedRow: FC<{
  items: ExploreItem[];
  headlines: Record<string, string>;
  look: FeaturedCardLook;
  onOpen: (url: string) => void;
}> = ({ items, headlines, look, onOpen }) => {
  const [active, setActive] = useState(0);
  return (
    <>
      <TileRow
        onScroll={row => {
          const card = row.firstElementChild;
          if (!(card instanceof HTMLElement)) return;
          // 12px: the row's `gap-3`.
          setActive(Math.min(items.length - 1, Math.round(row.scrollLeft / (card.offsetWidth + 12))));
        }}
      >
        {items.map(item => (
          <FeaturedCard
            key={item.id}
            item={item}
            headline={headlines[item.id]}
            look={look}
            onOpen={onOpen}
            className="w-[85%] shrink-0 snap-start"
          />
        ))}
      </TileRow>
      <div aria-hidden="true" className="mt-3 flex justify-center gap-1.5">
        {items.map((item, i) => (
          <span
            key={item.id}
            className={cn('h-1.5 rounded-full transition-all', i === active ? 'w-4 bg-muted' : 'w-1.5 bg-hairline')}
          />
        ))}
      </div>
    </>
  );
};

const SectionBody: FC<SectionBodyProps> = ({ resolved, listStyle, recents, headlines, onOpen }) => {
  const { section, items } = resolved;

  switch (section.kind) {
    case 'featured': {
      // The Finance chip draws the store card under its hero, so it reads apart from the All page's.
      const look: FeaturedCardLook = listStyle === 'banners' ? 'store' : 'spotlight';
      if (items.length === 1 && items[0]) {
        return (
          <div className="px-4">
            <FeaturedCard item={items[0]} headline={headlines[items[0].id]} look={look} onOpen={onOpen} />
          </div>
        );
      }
      return <FeaturedRow items={items} headlines={headlines} look={look} onOpen={onOpen} />;
    }
    case 'list':
      if (listStyle === 'banners') {
        return (
          <div className="flex flex-col gap-4.5 px-4">
            {items.map(item => (
              <AppBanner key={item.id} item={item} onOpen={onOpen} />
            ))}
          </div>
        );
      }
      return (
        <div className="px-4">
          <AppList items={items} onOpen={onOpen} />
        </div>
      );
    case 'recents':
      // The dApps opened last, newest first (`getRecentDapps` sorts them), on the rows of the other lists.
      // No second line: the recorded name is usually the dApp's host already. No writer has a favicon to
      // store, so the logo falls back to the site's by origin, as the capsule bar's does.
      if (recents.length === 0) return null;
      return (
        <div className="px-4" data-testid="explore-recents">
          <ListGroup surface="plain">
            {recents.map(dapp => (
              <AppRow
                key={dapp.url}
                url={dapp.url}
                name={dapp.name}
                icon={dapp.favicon ?? getFaviconUrl(dapp.origin)}
                onOpen={onOpen}
                testId="recent-dapp-row"
              />
            ))}
          </ListGroup>
        </div>
      );
  }
};

const NO_HEADLINES: Record<string, string> = {};

export interface ExploreEmptyState {
  /** Keys the state, so a different one animates in. */
  key: string;
  icon: IconName;
  title: string;
  description?: string;
  /** A chip with no apps yet: drawn as an open slot between app tiles, in the open page, not as a card. */
  comingSoon?: boolean;
}

/** The placeholder rows behind "Coming soon": each one fainter and a different length. */
const COMING_SOON_GHOST_ROWS = [
  { title: 'w-[42%]', line: 'w-[68%]', opacity: 'opacity-100' },
  { title: 'w-[34%]', line: 'w-[58%]', opacity: 'opacity-60' },
  { title: 'w-[46%]', line: 'w-[50%]', opacity: 'opacity-30' }
] as const;

/**
 * "Coming soon" for a chip with no apps: the Finance and Arcade tiles either side of a raised, open
 * slot for the next app, then the title and line, centred in the page. The tiles are the app's own
 * surfaces and icons, not a drawing. Decorative, so the picture is hidden from assistive tech.
 */
const ExploreComingSoon: FC<{ title: string; description?: string }> = ({ title, description }) => (
  <div data-testid="explore-empty" className="face-heading relative flex flex-col items-center px-7 pt-48 text-center">
    {/* Behind the picture: the app rows that will fill this page, fading out down the list. The
        three rows are 216px tall; the picture starts at 192px, where the last one has all but gone. */}
    <div aria-hidden="true" className="absolute inset-x-0 top-0 flex flex-col">
      {COMING_SOON_GHOST_ROWS.map(row => (
        <div key={row.title} className={cn('flex items-center gap-3 py-3', row.opacity)}>
          <span className="size-12 shrink-0 rounded-[14px] bg-fill" />
          <span className="flex flex-1 flex-col gap-2">
            <span className={cn('h-2.5 rounded-full bg-fill', row.title)} />
            <span className={cn('h-2 rounded-full bg-fill', row.line)} />
          </span>
        </div>
      ))}
    </div>
    <div aria-hidden="true" className="relative h-29 w-58">
      <span className="absolute left-2 top-9 flex size-18 -rotate-12 items-center justify-center rounded-[22px] bg-card-green text-pure-white shadow-raised">
        <Icon name={IconName.Coins} size="xl" fill="currentColor" className="h-10! w-10!" />
      </span>
      <span className="absolute right-2 top-9 flex size-18 rotate-12 items-center justify-center rounded-[22px] bg-card-purple text-pure-white shadow-raised">
        <Icon name={IconName.Rocket} size="xl" fill="currentColor" className="h-10! w-10!" />
      </span>
      <span className="absolute left-18 top-2 flex size-22 items-center justify-center rounded-[27px] bg-page text-accent-primary shadow-raised">
        <span className="absolute inset-2.5 rounded-[19px] border-2 border-dashed border-hairline" />
        <svg width="30" height="30" viewBox="0 0 24 24" fill="none">
          <path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
        </svg>
      </span>
    </div>
    <h3 className="relative mt-3.5 text-hero-name text-ink">{title}</h3>
    {description && <p className="relative mt-1 text-body-sm font-bold text-muted">{description}</p>}
  </div>
);

export interface ExploreSectionsProps {
  /** The sections the current chip shows, from `resolveExploreSections`. */
  sections: ResolvedExploreSection[];
  /** How `list` sections draw their apps; rows unless a chip asks for banners. */
  listStyle?: ExploreListStyle;
  recents: RecentDapp[];
  /** Featured cards' headlines by item id; a card without one shows its tagline. */
  headlines?: Record<string, string>;
  /** What to show when there are no sections: "coming soon" for a chip, "no results" for a search. */
  empty: ExploreEmptyState;
  /** Suppress empty state when an auxiliary featured card (e.g. built-in Prediction Markets) is rendered. */
  hideEmpty?: boolean;
  onOpen: (url: string) => void;
  /** Whether sections present on mount play the reveal. */
  reveal: boolean;
  /** Reveal position of the first section, after whatever reveals above it. */
  firstRevealIndex: number;
  /** Whether a section entering now is part of the page's first reveal (staggered) or a filter (not). */
  staggered: boolean;
}

export const ExploreSections: FC<ExploreSectionsProps> = ({
  sections,
  listStyle = 'rows',
  recents,
  headlines = NO_HEADLINES,
  empty,
  hideEmpty = false,
  onOpen,
  reveal,
  firstRevealIndex,
  staggered
}) => {
  const motionTokens = useExploreMotion();

  const shown = sections.filter(({ section }) => section.kind !== 'recents' || recents.length > 0);

  const sectionMotion = (index: number) => ({
    layout: true,
    custom: staggered ? firstRevealIndex + index : 0,
    variants: motionTokens.section,
    initial: exploreSectionVariant.hidden,
    animate: exploreSectionVariant.shown,
    exit: exploreSectionVariant.gone,
    transition: motionTokens.layout
  });

  return (
    <div className="relative flex flex-col gap-5">
      <AnimatePresence initial={reveal} mode="popLayout">
        {shown.length === 0 ? (
          hideEmpty ? null : (
            <motion.div key={`empty-${empty.key}`} {...sectionMotion(0)} className="px-4">
              {empty.comingSoon ? (
                <ExploreComingSoon title={empty.title} description={empty.description} />
              ) : (
                <EmptyState
                  data-testid="explore-empty"
                  icon={empty.icon}
                  title={empty.title}
                  description={empty.description}
                />
              )}
            </motion.div>
          )
        ) : (
          shown.map((resolved, index) => {
            const { section } = resolved;
            const motionProps = sectionMotion(index);
            return (
              <motion.section
                key={section.id}
                {...motionProps}
                aria-label={section.title}
                data-testid={`explore-section-${section.id}`}
                data-kind={section.kind}
                // The reveal order, rendered so it can be read: `style.opacity` is identical for
                // every revealing section whatever its place in the sequence. It reads the property
                // framer is given rather than recomputing it, so a test of the attribute is a test
                // of the animation input and the two cannot drift.
                data-reveal-index={motionProps.custom}
              >
                {listStyle === 'banners' && (
                  // Banners run tall, so a hairline marks where each section starts: the first one under
                  // the Finance hero, which the banner style always follows.
                  <div aria-hidden="true" className="mx-4 mb-5 h-px bg-hairline/50" />
                )}
                {/* Under the Finance hero the featured cards follow its headline with no title of their own. */}
                {!(listStyle === 'banners' && section.kind === 'featured') && (
                  <div className="px-4">
                    <SectionHeader size="xl" className="px-0 pb-3 **:font-black">
                      {section.title}
                    </SectionHeader>
                  </div>
                )}
                <SectionBody
                  resolved={resolved}
                  listStyle={listStyle}
                  recents={recents}
                  headlines={headlines}
                  onOpen={onOpen}
                />
              </motion.section>
            );
          })
        )}
      </AnimatePresence>
    </div>
  );
};
