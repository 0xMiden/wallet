import React from 'react';

import { useTranslation } from 'react-i18next';

import { hapticLight } from 'lib/mobile/haptics';
import { useClipboardCopy } from 'lib/ui/useClipboardCopy';
import { cn } from 'lib/ui/util';

import { AnimatedCopyIcon } from './AnimatedCopyIcon';
import { useDetailCardSurface } from './detail-card-surface';
import { Pill, PillSize } from './Pill';

export interface CopyChipProps {
  /** The value written to the clipboard. */
  text: string;
  /** The trimmed content shown inside the chip (an address or hash short-view). */
  children: React.ReactNode;
  size?: PillSize;
  className?: string;
  /**
   * The tap target is the chip's own 24px box, not the 44px hit area: for a chip with neighbours
   * closer than that area reaches (a note-id list), so a tap near its edge cannot copy the next one.
   */
  compactHitArea?: boolean;
  'data-testid'?: string;
  /**
   * A screen reader label; the copy glyph itself has no text of its own. A function receives the
   * current `copied` state, for a caller that wants a distinct "Copied" announcement.
   */
  'aria-label'?: string | ((copied: boolean) => string);
}

// A 44px-tall tap target on the 24px chip, drawn nowhere: 10px above and below, the InfoHint
// pattern, height set directly so Pill's border cannot shorten it. Pill's root is already
// `relative`, so the extension sits on the chip's own button.
const HIT_AREA = 'before:absolute before:inset-x-0 before:top-1/2 before:h-11 before:-translate-y-1/2';

/**
 * A Pill that copies `text` to the clipboard on tap: the hash/address chip variant of `Copy`
 * (`CopyButton` is the orange text-action variant for a detail row). Built on the same
 * `useClipboardCopy` hook as `CopyButton`, so both read from one clipboard/feedback
 * implementation, and the same copy glyph → check morph (`AnimatedCopyIcon`). `Pill`'s own tap
 * handler fires the haptic, so this hook is never asked to fire one itself.
 */
export const CopyChip: React.FC<CopyChipProps> = ({
  text,
  children,
  size = 'sm',
  className,
  compactHitArea = false,
  'data-testid': dataTestId,
  'aria-label': ariaLabel
}) => {
  const { t } = useTranslation();
  const { copied, copy } = useClipboardCopy(text);
  const plain = useDetailCardSurface() === 'plain';
  const label = typeof ariaLabel === 'function' ? ariaLabel(copied) : ariaLabel;

  if (plain) {
    // On a plain detail card the value is text like every other value in it, in the row's own type and
    // colour; the whole value still copies on tap, with the same haptic and announcement as the chip.
    return (
      <>
        <button
          type="button"
          onClick={() => {
            hapticLight();
            void copy();
          }}
          aria-label={label}
          data-testid={dataTestId}
          className={cn('relative min-w-0 truncate text-right', !compactHitArea && HIT_AREA)}
        >
          <span aria-live="polite" className="sr-only">
            {copied ? t('copied') : ''}
          </span>
          {children}
        </button>
        <input readOnly value={text} tabIndex={-1} aria-hidden="true" className="sr-only" />
      </>
    );
  }

  return (
    <>
      <Pill
        size={size}
        tone="neutral"
        // Fills the Pill's own glyph box; the morph is the one CopyButton also shows.
        icon={<AnimatedCopyIcon copied={copied} className="h-full w-full" />}
        onClick={() => void copy()}
        className={cn(!compactHitArea && HIT_AREA, className)}
        aria-label={label}
        data-testid={dataTestId}
      >
        {/* `aria-live` so "Copied" is announced even though nothing moves focus, mirroring
            `CopyButton` — the icon swap alone says nothing to a screen reader. */}
        <span aria-live="polite" className="sr-only">
          {copied ? t('copied') : ''}
        </span>
        {children}
      </Pill>
      {/* A sibling, not nested inside the Pill's own `<button>` — an `<input>` isn't valid
          interactive content inside a button. Carries the untrimmed value for the wallet's E2E
          suite (`playwright/e2e/helpers/history.ts`'s `readDetailRowFullValue`, which reaches it
          via the surrounding `DetailRow`'s testid); this is the one thing the frozen
          `app/atoms/CopyButton` this replaces did that plain `Clipboard.write` doesn't reproduce
          on its own (no hidden DOM copy source is needed for the real copy anymore). */}
      <input readOnly value={text} tabIndex={-1} aria-hidden="true" className="sr-only" />
    </>
  );
};
