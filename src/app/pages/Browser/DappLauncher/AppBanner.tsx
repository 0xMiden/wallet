/**
 * An app as a banner: the app's brand color as the art with its logo cropped large in the corner,
 * like the featured card's, then its name and its whole tagline beneath. The Finance chip lists its
 * apps this way, stacked, instead of as rows. The whole banner is one tap target that opens the app.
 */

import React, { type FC, useState } from 'react';

import { motion } from 'framer-motion';

import { useExploreMotion } from 'lib/animation';
import { type ExploreItem } from 'lib/dapp-browser';
import { hapticLight } from 'lib/mobile/haptics';

import { AppName, appTint, isRemoteIconUrl } from './AppIcon';

export interface AppBannerProps {
  item: ExploreItem;
  onOpen: (url: string) => void;
}

export const AppBanner: FC<AppBannerProps> = ({ item, onOpen }) => {
  const { press } = useExploreMotion();
  const [brokenMark, setBrokenMark] = useState<string | null>(null);
  const markBroken = Boolean(item.icon) && brokenMark === item.icon;

  return (
    <motion.button
      type="button"
      {...press}
      onClick={() => {
        hapticLight();
        onOpen(item.url);
      }}
      aria-label={item.name}
      data-testid="dapp-grid-card"
      data-dapp-url={item.url}
      className="flex w-full flex-col face-heading text-left outline-none focus-visible:ring-2 focus-visible:ring-accent-primary focus-visible:ring-offset-2 focus-visible:ring-offset-page rounded-2xl"
    >
      <span
        aria-hidden="true"
        className="relative block h-37.5 w-full overflow-hidden rounded-2xl"
        style={{ backgroundColor: item.brandColor ?? appTint(item.url) }}
      >
        {item.icon && !markBroken && (
          <img
            src={item.icon}
            alt=""
            draggable={false}
            crossOrigin={isRemoteIconUrl(item.icon) ? 'anonymous' : undefined}
            referrerPolicy={isRemoteIconUrl(item.icon) ? 'no-referrer' : undefined}
            onError={() => setBrokenMark(item.icon ?? null)}
            className="absolute -top-7.5 -right-6 size-47.5 -rotate-12 rounded-[40px] object-cover shadow-raised"
          />
        )}
      </span>
      <AppName className="mt-2 text-row-title font-black text-ink">{item.name}</AppName>
      <span className="text-body-sm font-semibold text-muted">{item.tagline}</span>
    </motion.button>
  );
};
