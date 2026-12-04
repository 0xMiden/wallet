/**
 * The featured app, as one full-bleed store card: the app's brand color as the art with its logo
 * cropped large in the corner, its category and headline over the top of the art, and a frosted bar
 * along the foot with its icon, name and an Open pill. The whole card is one tap target that opens
 * the app.
 */

import React, { type FC, useState } from 'react';

import { motion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { useExploreMotion } from 'lib/animation';
import { type ExploreItem } from 'lib/dapp-browser';
import { EXPLORE_FILTERS, getExploreCategoryGroup } from 'lib/dapp-browser/explore-catalog';
import { hapticLight } from 'lib/mobile/haptics';
import { cn } from 'lib/ui/util';

import { AppIcon, AppName, appTint } from './AppIcon';

export interface FeaturedCardProps {
  item: ExploreItem;
  /** The line over the art; the app's tagline when there is none. */
  headline?: string;
  onOpen: (url: string) => void;
  className?: string;
}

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

export const FeaturedCard: FC<FeaturedCardProps> = ({ item, headline, onOpen, className }) => {
  const { t } = useTranslation();
  const { press } = useExploreMotion();
  const [markBroken, setMarkBroken] = useState(false);
  const brand = item.brandColor ?? appTint(item.url);
  const group = getExploreCategoryGroup(item.category);
  const categoryKey = EXPLORE_FILTERS.find(filter => filter.id === group)?.labelKey;

  return (
    <motion.button
      type="button"
      {...press}
      onClick={() => {
        hapticLight();
        onOpen(item.url);
      }}
      aria-label={item.name}
      data-testid="explore-featured-card"
      data-dapp-url={item.url}
      className={cn(
        'relative flex h-82 w-full flex-col overflow-hidden rounded-2xl text-left text-pure-white outline-none',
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
          onError={() => setMarkBroken(true)}
          className="absolute -right-10 bottom-10 h-56 w-56 -rotate-12 rounded-4xl object-cover shadow-raised"
        />
      )}
      {/* A scrim from the top of the art, so the headline reads over the logo on any brand color. */}
      <span aria-hidden="true" className="absolute inset-0 bg-linear-to-b from-pure-black/50 to-transparent to-55%" />
      <span className="relative px-4.5 pt-4.5">
        {categoryKey && (
          <span className="block text-caption-heading font-extrabold tracking-wide uppercase opacity-85">
            {t(categoryKey)}
          </span>
        )}
        <span className="mt-1 line-clamp-4 block max-w-65 text-hero-name font-extrabold text-balance">
          {headline ?? item.tagline}
        </span>
      </span>
      <span className="relative mt-auto flex w-full items-center gap-2.5 bg-pure-black/55 px-3.5 py-3 backdrop-blur-lg">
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
