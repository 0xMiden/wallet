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

const MAX_SAMPLED_COLORS = 256;
const sampledColorCache = new Map<string, string | null>();
let sampleCanvas: HTMLCanvasElement | null = null;
let sampleContext: CanvasRenderingContext2D | null = null;

function resetSampleContext(): void {
  sampleCanvas = null;
  sampleContext = null;
}

function isSecurityError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'SecurityError';
}

function getSampleContext(): CanvasRenderingContext2D | null {
  if (sampleContext) {
    if (!sampleContext.isContextLost?.()) return sampleContext;
    resetSampleContext();
  }
  if (typeof document === 'undefined') return null;
  if (!sampleCanvas) {
    sampleCanvas = document.createElement('canvas');
    sampleCanvas.width = 1;
    sampleCanvas.height = 1;
  }
  const ctx = sampleCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx || ctx.isContextLost?.()) {
    resetSampleContext();
    return null;
  }
  sampleContext = ctx;
  return ctx;
}

function sampleIconCenterColor(img: HTMLImageElement): string | null | undefined {
  if (!img.naturalWidth || !img.naturalHeight) return null;
  const ctx = getSampleContext();
  if (!ctx) return undefined;
  const sx = Math.floor(img.naturalWidth / 2);
  const sy = Math.floor(img.naturalHeight / 2);
  try {
    ctx.clearRect(0, 0, 1, 1);
    ctx.drawImage(img, sx, sy, 1, 1, 0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    if (ctx.isContextLost?.()) {
      resetSampleContext();
      return undefined;
    }
    if (r === undefined || g === undefined || b === undefined || a === undefined) return undefined;
    if (a === 0) return null;
    if (a === 255) return `rgb(${r}, ${g}, ${b})`;
    return `rgba(${r}, ${g}, ${b}, ${Number((a / 255).toFixed(3))})`;
  } catch (error) {
    // Drop the canvas so a tainted or faulted surface cannot poison subsequent icons.
    resetSampleContext();
    // Tainted cross-origin images without CORS headers cannot be read back; cache null for that URL.
    return isSecurityError(error) ? null : undefined;
  }
}

function cacheSampledColor(src: string, color: string | null): void {
  if (sampledColorCache.size >= MAX_SAMPLED_COLORS && !sampledColorCache.has(src)) {
    const oldest = sampledColorCache.keys().next().value;
    if (oldest !== undefined) sampledColorCache.delete(oldest);
  }
  sampledColorCache.set(src, color);
}

/** Test-only: clear the cached icon center colors and lazy canvas context. */
export function _resetAppIconColorCacheForTest(): void {
  sampledColorCache.clear();
  resetSampleContext();
}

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
  const [sampled, setSampled] = useState<{ icon: string; color: string | null } | null>(null);
  const broken = Boolean(icon) && brokenIcon === icon;
  const showLetter = !icon || broken;
  const cachedColor = icon ? sampledColorCache.get(icon) : undefined;
  const sampledColor =
    !showLetter && icon
      ? cachedColor !== undefined
        ? cachedColor
        : sampled?.icon === icon
          ? sampled.color
          : null
      : null;
  const isTranslucentSample = sampledColor !== null && sampledColor.startsWith('rgba(');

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
      style={
        showLetter
          ? { backgroundColor: appTint(url) }
          : sampledColor && !isTranslucentSample
            ? { backgroundColor: sampledColor }
            : undefined
      }
    >
      {showLetter ? (
        <span className={letterVariants({ size })}>{appInitial(name, url)}</span>
      ) : (
        <>
          {isTranslucentSample && sampledColor && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-0"
              style={{ backgroundColor: sampledColor }}
            />
          )}
          <img
            key={icon}
            src={icon}
            alt=""
            crossOrigin={isRemoteIconUrl(icon) ? 'anonymous' : undefined}
            referrerPolicy={isRemoteIconUrl(icon) ? 'no-referrer' : undefined}
            className={imageVariants}
            onLoad={event => {
              if (!icon) return;
              if (sampledColorCache.has(icon)) {
                const cached = sampledColorCache.get(icon) ?? null;
                if (cached !== null) {
                  setSampled(prev => (prev?.icon === icon && prev.color === cached ? prev : { icon, color: cached }));
                }
                return;
              }
              const img = event.currentTarget;
              if (!img.naturalWidth || !img.naturalHeight) return;
              const color = sampleIconCenterColor(img);
              if (color === undefined) return;
              cacheSampledColor(icon, color);
              if (color !== null) setSampled({ icon, color });
            }}
            onError={() => setBrokenIcon(icon)}
            draggable={false}
          />
        </>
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
