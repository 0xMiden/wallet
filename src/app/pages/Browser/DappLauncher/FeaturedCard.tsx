/**
 * The featured app, in one of two looks, so the Finance chip's cards read apart from the All page's:
 *
 * - `spotlight` (All): one full-bleed card in the app's brand color, its logo cropped large in the
 *   corner, its category pill and headline over the top of the art, and a frosted bar along the foot
 *   with its icon, name and an Open pill.
 * - `store` (Finance): the brand color as art with the logo and category pill, then the app's icon and
 *   name and its headline on the page surface under it.
 *
 * The whole card is one tap target that opens the app.
 */

import React, { type FC, useState } from 'react';

import { motion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { SHIELD_ZONE_THEME } from 'app/components/shield/ShieldZoneStyles';
import { useExploreMotion } from 'lib/animation';
import { type ExploreItem } from 'lib/dapp-browser';
import { EXPLORE_FILTERS, getExploreCategoryGroup } from 'lib/dapp-browser/explore-catalog';
import { hapticLight } from 'lib/mobile/haptics';
import { useBurnerShieldEnabled } from 'lib/remote-config/use-feature-availability';
import { cn } from 'lib/ui/util';

import { AppIcon, AppName, appTint, isRemoteIconUrl } from './AppIcon';

export interface FeaturedCardProps {
  item: ExploreItem;
  /** The line over the art; the app's tagline when there is none. */
  headline?: string;
  onOpen: (url: string) => void;
  /** Which of the two cards to draw; `spotlight` unless the page asks for the store card. */
  look?: FeaturedCardLook;
  className?: string;
}

export type FeaturedCardLook = 'spotlight' | 'store';

/** The app's category as a light pill: it reads on every brand color, from Darwin's gold to Miden Name's near-black. */
const CategoryPill: FC<{ children: React.ReactNode; className?: string }> = ({ children, className }) => (
  <span
    className={cn(
      'flex h-6.5 w-fit items-center rounded-full bg-page/90 px-2.75 text-caption-heading font-extrabold text-ink shadow-raised [backdrop-filter:blur(12px)] [-webkit-backdrop-filter:blur(12px)]',
      className
    )}
  >
    {children}
  </span>
);

/** Whether a `#rrggbb` color is light enough that text on it should be dark. */
export function isLightColor(hex: string): boolean {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!match?.[1]) return false;
  const value = parseInt(match[1], 16);
  const channel = (shift: number) => {
    const c = ((value >> shift) & 0xff) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(16) + 0.7152 * channel(8) + 0.0722 * channel(0) > 0.5;
}

export const FeaturedCard: FC<FeaturedCardProps> = ({ item, headline, onOpen, look = 'spotlight', className }) => {
  const { t } = useTranslation();
  const { press } = useExploreMotion();
  const [brokenMark, setBrokenMark] = useState<string | null>(null);
  const markBroken = Boolean(item.icon) && brokenMark === item.icon;
  const brand = item.brandColor ?? appTint(item.url);
  const group = getExploreCategoryGroup(item.category);
  const categoryKey = EXPLORE_FILTERS.find(filter => filter.id === group)?.labelKey;
  const burnerShieldEnabled = useBurnerShieldEnabled();
  const showPublicZoneBadge = burnerShieldEnabled && item.zone === 'public';

  if (look === 'store') {
    return (
      <motion.button
        type="button"
        {...press}
        onClick={() => {
          hapticLight();
          onOpen(item.url);
        }}
        aria-label={showPublicZoneBadge ? `${item.name}, ${t('shieldExploreZonePublic')}` : item.name}
        data-testid="explore-featured-card"
        data-dapp-url={item.url}
        className={cn(
          'flex w-full flex-col overflow-hidden rounded-2xl border border-hairline bg-page text-left face-heading outline-none',
          'focus-visible:ring-2 focus-visible:ring-accent-primary focus-visible:ring-offset-2 focus-visible:ring-offset-page',
          className
        )}
      >
        <span className="relative block h-37.5 w-full shrink-0 overflow-hidden">
          <span
            data-slot="featured-art"
            aria-hidden="true"
            className="absolute inset-0 block"
            style={{ backgroundColor: brand }}
          >
            {item.icon && !markBroken && (
              <img
                src={item.icon}
                alt=""
                draggable={false}
                crossOrigin={isRemoteIconUrl(item.icon) ? 'anonymous' : undefined}
                referrerPolicy={isRemoteIconUrl(item.icon) ? 'no-referrer' : undefined}
                onError={() => setBrokenMark(item.icon ?? null)}
                className="absolute -top-6.5 -right-5.5 size-42.5 -rotate-12 rounded-[28px] object-cover shadow-raised"
              />
            )}
          </span>
          {showPublicZoneBadge ? (
            <span className="absolute top-3 left-3 flex items-center gap-1.5">
              {categoryKey && <CategoryPill>{t(categoryKey)}</CategoryPill>}
              <span className={SHIELD_ZONE_THEME.public.overlayBadgeClass}>{t('shieldExploreZonePublic')}</span>
            </span>
          ) : (
            categoryKey && <CategoryPill className="absolute top-3 left-3">{t(categoryKey)}</CategoryPill>
          )}
        </span>
        <span className="flex flex-1 flex-col px-4 pt-3.5 pb-4.5">
          <span className="flex items-center gap-2">
            <AppIcon
              url={item.url}
              name={item.name}
              icon={item.icon}
              className="size-5.5 rounded-md ring-1 ring-hairline [&>img]:size-5.5 [&>span]:text-xs"
            />
            <AppName className="min-w-0 text-body-sm font-extrabold text-muted">{item.name}</AppName>
          </span>
          <span className="mt-1.5 line-clamp-4 text-title-section font-black text-ink">{headline ?? item.tagline}</span>
        </span>
      </motion.button>
    );
  }

  return (
    <motion.button
      type="button"
      {...press}
      onClick={() => {
        hapticLight();
        onOpen(item.url);
      }}
      aria-label={showPublicZoneBadge ? `${item.name}, ${t('shieldExploreZonePublic')}` : item.name}
      data-testid="explore-featured-card"
      data-dapp-url={item.url}
      className={cn(
        'relative flex h-82 w-full flex-col overflow-hidden rounded-2xl text-left text-pure-white face-heading outline-none',
        'focus-visible:ring-2 focus-visible:ring-accent-primary focus-visible:ring-offset-2 focus-visible:ring-offset-page',
        className
      )}
      style={{ backgroundColor: brand }}
    >
      {item.icon && !markBroken && (
        <img
          data-slot="featured-art"
          src={item.icon}
          alt=""
          aria-hidden="true"
          draggable={false}
          crossOrigin={isRemoteIconUrl(item.icon) ? 'anonymous' : undefined}
          referrerPolicy={isRemoteIconUrl(item.icon) ? 'no-referrer' : undefined}
          onError={() => setBrokenMark(item.icon ?? null)}
          className="absolute -right-10 bottom-10 h-56 w-56 -rotate-12 rounded-4xl object-cover shadow-raised"
        />
      )}
      {/* A scrim from the top of the art, so the headline reads over the logo on any brand color. */}
      <span aria-hidden="true" className="absolute inset-0 bg-linear-to-b from-pure-black/50 to-transparent to-55%" />
      <span className="relative px-4.5 pt-4.5">
        {showPublicZoneBadge ? (
          <span className="flex items-center gap-1.5">
            {categoryKey && <CategoryPill>{t(categoryKey)}</CategoryPill>}
            <span className={SHIELD_ZONE_THEME.public.overlayBadgeClass}>{t('shieldExploreZonePublic')}</span>
          </span>
        ) : (
          categoryKey && <CategoryPill>{t(categoryKey)}</CategoryPill>
        )}
        <span className="mt-2.5 line-clamp-4 block max-w-65 text-hero-name font-extrabold text-balance">
          {headline ?? item.tagline}
        </span>
      </span>
      <span className="relative mt-auto flex w-full items-center gap-2.5 bg-pure-black/55 px-3.5 py-3 [backdrop-filter:blur(16px)] [-webkit-backdrop-filter:blur(16px)]">
        <AppIcon url={item.url} name={item.name} icon={item.icon} surface="fill" />
        <AppName className="min-w-0 flex-1 truncate text-row-title font-extrabold">{item.name}</AppName>
        {/* The card is the tap target, so this reads as its action rather than a second button. */}
        <span className="flex h-8 shrink-0 items-center rounded-full bg-page px-3.5 text-action font-extrabold text-ink">
          {t('exploreOpen')}
        </span>
      </span>
    </motion.button>
  );
};
