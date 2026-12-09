import React, { FC, ChangeEvent, KeyboardEvent, MutableRefObject, RefObject, useCallback, useRef } from 'react';

import classNames from 'clsx';

import { Icon, IconName } from 'app/icons/v2';

import { ClearFieldButton } from './ClearFieldButton';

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
  /** Optional external ref forwarded to the underlying input element. */
  inputRef?: MutableRefObject<HTMLInputElement | null> | RefObject<HTMLInputElement | null>;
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
  inputRef: externalInputRef,
  'data-testid': dataTestId
}) => {
  const internalRef = useRef<HTMLInputElement | null>(null);

  const setMergedInputRef = useCallback(
    (node: HTMLInputElement | null) => {
      internalRef.current = node;
      if (externalInputRef && 'current' in externalInputRef) {
        (externalInputRef as MutableRefObject<HTMLInputElement | null>).current = node;
      }
    },
    [externalInputRef]
  );

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && onSubmit) {
      e.preventDefault();
      onSubmit();
    } else if (e.key === 'Escape' && onEscape) {
      e.preventDefault();
      e.stopPropagation();
      onEscape();
    }
  };

  const handleClear = () => {
    onChange('');
    internalRef.current?.focus();
  };

  return (
    <div
      className={classNames(
        // Direction B: the shared `fill`, no border; an accent ring while typing.
        'relative flex w-full items-center rounded-full bg-fill',
        focusRing && 'focus-within:ring-[1.5px] focus-within:ring-accent-primary',
        size === 'sm' ? 'h-9' : 'h-11',
        className
      )}
    >
      <Icon
        name={IconName.Search}
        size="sm"
        fill="currentColor"
        aria-hidden="true"
        className={classNames('pointer-events-none absolute shrink-0 text-muted', size === 'sm' ? 'left-3' : 'left-4')}
      />
      <input
        ref={setMergedInputRef}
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
          value ? 'pr-11' : 'pr-4',
          // #503: the placeholder reads as a hint, `muted` against the typed `ink`, and gives way to the caret.
          'placeholder:text-muted focus:placeholder:text-transparent'
        )}
      />
      {value && <ClearFieldButton onClear={handleClear} className="absolute right-0 top-1/2 -translate-y-1/2" />}
    </div>
  );
};

export default SearchInput;
