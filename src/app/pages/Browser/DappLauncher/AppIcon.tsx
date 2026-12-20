/**
 * An app's icon on Explore: a 12px-radius tile holding the app's image, or its initial on a tint.
 *
 * The tint comes from the app's host through the same hash and palette as contact avatars, so an
 * app keeps its color on every visit and two apps rarely share one.
 */

import React, { type FC, useState } from 'react';

import { cva } from 'class-variance-authority';

import { tintForAddress } from 'components/contacts/ContactAvatar';
import { cn } from 'lib/ui/util';

/** `row`: 40px, the design system's list avatar. `hero`: 72px, on a featured card. */
export type AppIconSize = 'row' | 'hero';

/** The surface the icon sits on. An image tile takes the other one, so it keeps its shape. */
export type AppIconSurface = 'page' | 'fill';

const tileVariants = cva('flex shrink-0 items-center justify-center overflow-hidden rounded-xl', {
  variants: {
    size: {
      row: 'h-10 w-10',
      hero: 'h-18 w-18'
    } satisfies Record<AppIconSize, string>
  },
  defaultVariants: { size: 'row' }
});

// The image fills the whole tile, edge to edge, clipped to its rounded corners.
const imageVariants = 'relative h-full w-full object-cover';

const letterVariants = cva('font-heading font-extrabold text-pure-white', {
  variants: {
    size: {
      row: 'text-lg',
      hero: 'text-3xl'
    } satisfies Record<AppIconSize, string>
  },
  defaultVariants: { size: 'row' }
});

/**
 * The color behind an app's initial: stable per host, so the same app keeps its color whichever
 * path or trailing slash it was opened with.
 */
export function appTint(url: string): string {
  let host = url;
  try {
    host = new URL(url).hostname.replace(/^www\./, '');
  } catch {
    // Not a full URL: hash it as given.
  }
  return tintForAddress(host);
}

/** The initial of an app's name, or of its url when it has no name. */
export function appInitial(name: string, url: string): string {
  const source = name.trim() || url.replace(/^https?:\/\/(www\.)?/i, '');
  return (Array.from(source)[0] ?? '?').toUpperCase();
}

/** True for remote HTTP(S) Explore icon URLs that require CORS/no-referrer attributes under COEP require-corp. */
export const isRemoteIconUrl = (url: string): boolean => /^https?:\/\//i.test(url);

export interface AppIconProps {
  url: string;
  name: string;
  icon?: string;
  size?: AppIconSize;
  surface?: AppIconSurface;
  className?: string;
}

export const AppIcon: FC<AppIconProps> = ({ url, name, icon, size = 'row', surface = 'page', className }) => {
  const [brokenIcon, setBrokenIcon] = useState<string | null>(null);
  const broken = Boolean(icon) && brokenIcon === icon;
  const showLetter = !icon || broken;

  return (
    <span
      data-slot="app-icon"
      data-letter={showLetter ? 'true' : undefined}
      aria-hidden="true"
      className={cn(
        tileVariants({ size }),
        'relative',
        !showLetter && (surface === 'fill' ? 'bg-page' : 'bg-fill'),
        className
      )}
      style={showLetter ? { backgroundColor: appTint(url) } : undefined}
    >
      {!showLetter && icon && (
        // Behind the image, its own centre magnified to fill the tile: an icon drawn on a transparent
        // ground (a shield, a badge) sits on its own main colour instead of the grey tile. An opaque
        // icon covers it completely.
        <img
          src={icon}
          alt=""
          aria-hidden="true"
          crossOrigin={isRemoteIconUrl(icon) ? 'anonymous' : undefined}
          referrerPolicy={isRemoteIconUrl(icon) ? 'no-referrer' : undefined}
          onError={() => setBrokenIcon(icon)}
          draggable={false}
          className="pointer-events-none absolute inset-0 h-full w-full scale-[100] object-cover"
        />
      )}
      {showLetter ? (
        <span className={letterVariants({ size })}>{appInitial(name, url)}</span>
      ) : (
        <img
          src={icon}
          alt=""
          crossOrigin={isRemoteIconUrl(icon) ? 'anonymous' : undefined}
          referrerPolicy={isRemoteIconUrl(icon) ? 'no-referrer' : undefined}
          className={imageVariants}
          onError={() => setBrokenIcon(icon)}
          draggable={false}
        />
      )}
    </span>
  );
};

export interface AppNameProps {
  children: React.ReactNode;
  className?: string;
}

/** An app's name, on one line, truncated. */
export const AppName: FC<AppNameProps> = ({ children, className }) => (
  <span className={cn('block truncate', className)}>{children}</span>
);
