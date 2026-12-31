import React, { FC, ChangeEvent, KeyboardEvent, useRef } from 'react';

import classNames from 'clsx';

import { Icon, IconName } from 'app/icons/v2';

import { ClearFieldButton } from './ClearFieldButton';
import { outlineSurfaceClassName } from './surfaces';

export interface SearchInputProps {
  value: string;
  onChange: (value: string) => void;
  /** Fired when the user presses Enter (or the mobile keyboard's go/return key). */
  onSubmit?: () => void;
  /** Fired when the user presses Escape, e.g. to close a search that opened in place. */
  onEscape?: () => void;
  placeholder?: string;
  className?: string;
  autoFocus?: boolean;
  /** Set to `'url'` for URL entry — also disables autocapitalize/autocorrect. */
  inputMode?: 'text' | 'url' | 'search';
  /** `md` (44px) in a page or sheet; `sm` (36px) fits a header row. Same look at both sizes. */
  size?: 'md' | 'sm';
  /** The accent ring while typing. Off for a tab header's field, whose search button already shows it is open. */
  focusRing?: boolean;
  /** The text alone, for an owner that draws the pill, its glyph and its clear action itself (`TabHeader`). */
  bare?: boolean;
  /** Optional external ref forwarded to the underlying input element. */
  inputRef?: { readonly current: HTMLInputElement | null };
  'data-testid'?: string;
}

export const SearchInput: FC<SearchInputProps> = ({
  value,
  onChange,
  onSubmit,
  onEscape,
  placeholder = 'Search',
  className,
  autoFocus,
  inputMode,
  size = 'md',
  focusRing = true,
  bare = false,
  inputRef: externalInputRef,
  'data-testid': dataTestId
}) => {
  const internalRef = useRef<HTMLInputElement>(null);

  const inputRef = externalInputRef ?? internalRef;

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.keyCode === 229) return;
    if (e.key === 'Enter' && onSubmit) {
      e.preventDefault();
      onSubmit();
    } else if (e.key === 'Escape' && onEscape) {
      e.stopPropagation();
      if (e.nativeEvent.isComposing) return;
      e.preventDefault();
      onEscape();
    }
  };

  const handleClear = () => {
    onChange('');
    inputRef.current?.focus();
  };

  return (
    <div
      className={classNames(
        // No fill: the page under a grey hairline edge; an accent ring while typing.
        'relative flex w-full items-center rounded-full',
        !bare && outlineSurfaceClassName,
        // Typing turns the edge accent, drawn inside: a ring outside was clipped where the field opens a scrolling body.
        focusRing &&
          'focus-within:border-accent-primary focus-within:ring-[0.5px] focus-within:ring-inset focus-within:ring-accent-primary',
        size === 'sm' ? 'h-9' : 'h-11',
        className
      )}
    >
      {!bare && (
        <Icon
          name={IconName.Search}
          size="sm"
          fill="currentColor"
          aria-hidden="true"
          className={classNames(
            'pointer-events-none absolute shrink-0 text-muted',
            size === 'sm' ? 'left-3' : 'left-4'
          )}
        />
      )}
      <input
        ref={inputRef}
        type="text"
        data-testid={dataTestId}
        data-command-escape-handled={onEscape ? 'true' : undefined}
        value={value}
        onChange={(e: ChangeEvent<HTMLInputElement>) => onChange(e.target.value)}
        onKeyDown={onSubmit || onEscape ? handleKeyDown : undefined}
        placeholder={placeholder}
        aria-label={placeholder}
        autoFocus={autoFocus}
        inputMode={inputMode}
        enterKeyHint={onSubmit ? (inputMode === 'url' ? 'go' : 'search') : 'done'}
        autoCapitalize={inputMode === 'url' ? 'none' : undefined}
        autoCorrect={inputMode === 'url' ? 'off' : undefined}
        spellCheck={inputMode === 'url' ? false : undefined}
        className={classNames(
          // `text-body`: 16px, since anything smaller makes iOS zoom the page on focus, and Inter,
          // since a query can be an address, which reads badly in the rounded display face.
          'h-full w-full min-w-0 bg-transparent text-body text-ink outline-none',
          size === 'sm' ? 'pl-9' : 'pl-11',
          // Room for the clear button only while it shows.
          value && !bare ? 'pr-11' : 'pr-4',
          // #503: the placeholder reads as a hint, `muted` against the typed `ink`, and gives way to the caret.
          'placeholder:text-muted focus:placeholder:text-transparent'
        )}
      />
      {value && !bare && (
        <ClearFieldButton onClear={handleClear} className="absolute right-0 top-1/2 -translate-y-1/2" />
      )}
    </div>
  );
};

export default SearchInput;
