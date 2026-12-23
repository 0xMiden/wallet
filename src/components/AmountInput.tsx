import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';

import classNames from 'clsx';
import CurrencyInput, { CurrencyInputOnChangeValues } from 'react-currency-input-field';

import { Icon, IconName } from 'app/icons/v2';
import { AnimatedAmountText, amountGroupSeparator, groupedAmountText } from 'components/AnimatedAmountText';
import { ACCENT_CLASSES, FlowAccent } from 'components/flow/accent';
import { ClearFieldButton } from 'components/ui/ClearFieldButton';
import { Skeleton, SkeletonTone } from 'components/ui/Skeleton';
import { getCurrentLocale } from 'lib/i18n/core';
import { isMobile } from 'lib/platform';
import type { UiEvidenceInput } from 'lib/telemetry/ui-producer-diagnostics';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import { UserErrorId } from 'lib/telemetry/user-visible-error';
import { clearFieldValue } from 'lib/ui/clear-field';

/**
 * Scale the amount text down as the entered value grows, to avoid overflow
 * on narrow mobile screens: a short value renders at 4rem and a long one
 * (including a computed token amount with 18 decimals) settles at a smaller size. The only size an amount takes: a fixed
 * size beside it would win, since Tailwind emits an arbitrary size after text-3xl.
 */
export function amountTextSize(value?: string): string {
  const len = value?.length || 4;
  if (len >= 25) return 'text-xl';
  if (len >= 19) return 'text-2xl';
  if (len >= 13) return 'text-3xl';
  if (len >= 10) return 'text-4xl';
  if (len >= 7) return 'text-5xl';
  return 'text-[4rem]';
}

/** `size="hero"`: a step whose amount is the page's one subject (Send's amount step), a step up at every length. */
export function heroAmountTextSize(value?: string): string {
  const len = value?.length || 1;
  if (len >= 17) return 'text-3xl';
  if (len >= 13) return 'text-4xl';
  if (len >= 10) return 'text-5xl';
  if (len >= 7) return 'text-[4rem]';
  return 'text-[5.5rem]';
}

/**
 * The entry's caption and its figure type at the value's length step. A review that restates the
 * amount it took over (the earn deposit's) sets them from here, so it cannot drift from this step.
 */
const captionType = 'font-heading text-2xl font-bold leading-none';
export const amountCaptionClassName = `${captionType} text-muted`;
export function amountFigureClassName(value?: string): string {
  return classNames('font-heading font-extrabold leading-none', amountTextSize(value));
}

/** The centred input overlays the invisible sizing copy in one grid cell and takes its width. */
const CENTERED_INPUT_LAYOUT = '[grid-area:1/1] w-0 min-w-full caret-accent-primary';
// `min-w-0`: an input's automatic flex minimum is its intrinsic width, which would push the clear button out.
const INLINE_INPUT_LAYOUT = 'w-full min-w-0';

/**
 * Accept a comma as the decimal separator (comma-decimal locales/keyboards — es,
 * de, fr, …) by normalizing it to a dot before the field parses the input (#433).
 * The field keeps the emitted value "."-normalized for the tx pipeline, so there
 * is no locale detection and no downstream change.
 *
 * When a dot is already present the commas are treated as thousands groupings
 * (e.g. a pasted `1,000.50`) and dropped, so the value stays `1000.50` rather than
 * collapsing to a broken multi-dot string. Otherwise the comma is the decimal point
 * and becomes a dot.
 *
 * This is aimed at *typed* input, which is the reported problem. Pasting a fully
 * formatted grouped number is not reliably parsed and is an accepted limitation
 * (this field disables grouped input anyway): a bare `1,000` is ambiguous and
 * resolves to `1.000`, and a European-format `1.000,50` (dot groups + comma
 * decimal) mis-parses because the comma decimal is dropped as if it were a group.
 */

export function normalizeDecimalInput(rawValue: string): string {
  if (rawValue.includes('.')) {
    return rawValue.replace(/,/g, '');
  }
  return rawValue.replace(/,/g, '.');
}

export function normalizeLeadingZeroes(value: string): string {
  return value
    .replace(/^(-?)\.(?=\d)/, '$10.')
    .replace(/^(-?)0+(?=\d)/, '$1')
    .replace(/^(-?)0+(?=\.|$)/, '$10');
}

export interface AmountInputProps {
  /** Identifies the displayed error for reporting; null marks a display that is not an error. */
  errorId?: UserErrorId | null;
  errorDiagnostics?: UiEvidenceInput;
  value?: string;
  /** Display-only estimate while unfocused; callbacks always retain the exact value. */
  unfocusedDisplayValue?: string;
  /** Exact decimal text for token flows; avoids the currency library's Number coercion. */
  preservePrecision?: boolean;
  /** Exact-token flows can opt into their own precision validation instead of the send default. */
  decimalsLimit?: number;
  maxLength?: number;
  allowNegativeValue?: boolean;
  /** Disable blur callbacks when the displayed value is a compact view of an exact selection. */
  formatValueOnBlur?: boolean;
  onValueChange?: (value: string | undefined, name?: string, values?: CurrencyInputOnChangeValues) => void;
  placeholder?: string;
  /** Small heading above the amount (e.g. "Select Amount"), optionally a node with a network pill. */
  label?: React.ReactNode;
  /** Already-translated error text. Renders a red row with an info icon below the amount. */
  error?: string;
  /**
   * The error takes the place of the first line under the amount, in its type, so nothing below moves when it
   * comes or goes: the secondary line, with the helper kept under it, or the helper where that is the only line.
   */
  errorInPlace?: boolean;
  /**
   * Swap's stacked sides: each label is a heading in `ink`, like a step's title, with the lines close under the
   * amount and the token selector apart from them.
   */
  groupLines?: boolean;
  /**
   * With `groupLines`: the token selector sits beside the label, the figure is a step smaller and the lines close
   * in, so both of Swap's sides fit above the keyboard. `useKeyboardTuck` says when, and moves the parts.
   */
  tucked?: boolean;
  /** Marks the field invalid even when no error text is needed. */
  invalid?: boolean;
  /** Secondary lines under the amount, e.g. "Available 200 USDC" / "≈ $200 USD". */
  helper?: React.ReactNode;
  /** Denomination controls remain reachable even when the amount is invalid. */
  secondary?: React.ReactNode;
  /** Inline denomination choice beside the figure, separate from the asset picker. */
  unitControl?: React.ReactNode;
  /** Token chip rendered under the accent divider (e.g. "Select a token" / "USDC ▾"). */
  tokenSelector?: React.ReactNode;
  /**
   * The flow this field belongs to, which colours the divider under the amount
   * (design-system.md, "Action colours"). Defaults to the brand orange.
   */
  accent?: FlowAccent;
  /** Whether to render the accent divider. Defaults to true. */
  showDivider?: boolean;
  autoFocus?: boolean;
  disabled?: boolean;
  /** Show a skeleton in place of the value while the amount is being computed. */
  loading?: boolean;
  /** The skeleton's tone: `onFill` when the field sits on a `fill` card. Defaults to `fill`. */
  skeletonTone?: SkeletonTone;
  /** A unit drawn before the number (e.g. "$"), outside the input so the value stays bare digits. */
  prefix?: React.ReactNode;
  /**
   * `center` sizes the input to its value and centres it with the prefix, which it draws smaller and
   * raised, like a price. Defaults to `left`, the send and swap layout.
   */
  align?: 'left' | 'center';
  /**
   * `compact` draws a smaller figure with less space above it, for a field that shares a card with other rows.
   * Defaults to `default`, the send and swap size. `hero` draws it a step larger (`heroAmountTextSize`).
   */
  size?: 'default' | 'compact' | 'hero';
  'aria-label'?: string;
  className?: string;
  'data-testid'?: string;
}

/**
 * Reusable left-aligned amount field: big scalable numeric input, an orange
 * underline divider, optional label / helper lines / token selector chip.
 * Purely presentational and free of send-flow imports so swap and other
 * screens can drop it in.
 */
export const AmountInput: React.FC<AmountInputProps> = ({
  value,
  unfocusedDisplayValue,
  preservePrecision = false,
  decimalsLimit = 6,
  maxLength = 16,
  allowNegativeValue = false,
  formatValueOnBlur = true,
  onValueChange,
  placeholder = '0.00',
  label,
  error,
  groupLines = false,
  tucked = false,
  errorInPlace = false,
  errorId,
  errorDiagnostics,
  invalid = false,
  helper,
  secondary,
  unitControl,
  tokenSelector,
  accent = 'brand',
  showDivider = true,
  autoFocus,
  disabled,
  loading,
  skeletonTone,
  prefix,
  align = 'left',
  size = 'default',
  'aria-label': ariaLabel,
  className,
  'data-testid': dataTestId
}) => {
  useUserVisibleError(error ? errorId : null, 'field', undefined, errorDiagnostics);
  const inputRef = useRef<HTMLInputElement>(null);
  const groupedMeasureRef = useRef<HTMLSpanElement>(null);
  const pendingSelection = useRef<{ value: string; start: number; end: number } | null>(null);
  const [focused, setFocused] = useState(false);
  // The animated figure (AnimatedAmountText) draws the caret, so it needs the input's selection.
  const [caret, setCaret] = useState<number | null>(null);
  const [rangeSelected, setRangeSelected] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const locale = getCurrentLocale();
  const group = useMemo(() => amountGroupSeparator(locale), [locale]);
  const syncSelection = () => {
    const input = inputRef.current;
    const start = input?.selectionStart ?? null;
    const end = input?.selectionEnd ?? null;
    if (!input || document.activeElement !== input || start === null || end === null) {
      setCaret(null);
      setRangeSelected(false);
      return;
    }
    setRangeSelected(start !== end);
    setCaret(start === end ? start : null);
  };
  useLayoutEffect(() => {
    const selection = pendingSelection.current;
    const input = inputRef.current;
    if (selection && input?.value === selection.value) {
      input.setSelectionRange(selection.start, selection.end);
      pendingSelection.current = null;
    }
    if (preservePrecision) syncSelection();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  const showEstimate = unfocusedDisplayValue !== undefined && unfocusedDisplayValue !== '' && !focused;
  const rawFigureValue = showEstimate ? unfocusedDisplayValue : value;
  // The exact-precision field draws its figure grouped ("1,250"), so its size steps count the marks too.
  const groupsFigure = preservePrecision && !showEstimate && group !== null;
  const figureValue = groupsFigure && rawFigureValue ? groupedAmountText(rawFigureValue, group) : rawFigureValue;
  const centered = align === 'center';
  const showClear = Boolean(value) && !disabled && !loading;
  // On a phone, clearing leaves the keyboard as it is: up while the amount is typed, down when it was put away.
  const clear = () => {
    const typing = !isMobile() || document.documentElement.dataset.keyboardOpen === 'true';
    clearFieldValue(inputRef.current, { focus: typing });
    // iOS can close the keyboard and leave the field active, and would raise it again for this tap.
    if (!typing) inputRef.current?.blur();
  };
  // Reserve the unit choice and clear target on narrow screens before the figure grows.
  const compact = size === 'compact';
  const figureLength = figureValue?.length ?? 0;
  const restingFigureSize = compact
    ? figureLength >= 10
      ? 'text-xl'
      : figureLength >= 6
        ? 'text-2xl'
        : 'text-3xl'
    : unitControl
      ? figureLength >= 6
        ? 'text-3xl'
        : figureLength >= 4
          ? 'text-4xl'
          : 'text-5xl'
      : size === 'hero'
        ? heroAmountTextSize(figureValue)
        : amountTextSize(figureValue);
  const figureSize = tucked && figureLength < 7 ? 'text-5xl' : restingFigureSize;
  const linePart = groupLines ? 'line' : undefined;
  const amountClasses = classNames(
    'font-heading font-extrabold leading-none',
    figureSize,
    centered ? 'text-center' : 'text-left'
  );
  const stateClasses =
    invalid || error
      ? 'text-negative-ink placeholder-red-500'
      : value
        ? 'text-ink'
        : 'text-grey-300 placeholder-grey-300';
  // The animated figure stands in for the input's own text and caret, except while a range is selected
  // (the selection highlight belongs to the real text) or the text outgrows the field and scrolls.
  const animatedFigure = preservePrecision && !showEstimate && !rangeSelected && !overflowing;
  useLayoutEffect(() => {
    if (!preservePrecision) return undefined;
    // Measured on a hidden grouped copy: the marks make the drawn figure wider than the input's own text.
    const measure = () => {
      const input = inputRef.current;
      const grouped = groupedMeasureRef.current;
      setOverflowing(!!input && !!grouped && grouped.offsetWidth > input.clientWidth + 1);
    };
    measure();
    const input = inputRef.current;
    const grouped = groupedMeasureRef.current;
    if (!input || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(input);
    if (grouped) observer.observe(grouped);
    return () => observer.disconnect();
  }, [preservePrecision, value, figureSize, group, align, loading, disabled]);
  const inputTextClasses = animatedFigure
    ? classNames(
        'text-transparent caret-transparent',
        invalid || error ? 'placeholder-red-500' : 'placeholder-grey-300'
      )
    : stateClasses;
  const input = (layoutClassName: string) => {
    const overlaid = unfocusedDisplayValue !== undefined || preservePrecision;
    const controlLayout = overlaid ? 'w-full min-w-0 [grid-area:1/1]' : layoutClassName;
    const control = preservePrecision ? (
      <input
        ref={inputRef}
        type="text"
        inputMode="decimal"
        className={classNames(
          amountClasses,
          'bg-transparent p-0 outline-none',
          controlLayout,
          inputTextClasses,
          showEstimate && 'opacity-0'
        )}
        value={value ?? ''}
        onChange={event => {
          const raw = event.target.value;
          const decimalNormalized = normalizeDecimalInput(raw);
          const normalized = normalizeLeadingZeroes(decimalNormalized);
          const pattern = allowNegativeValue ? /^-?\d*(?:\.\d*)?$/ : /^\d*(?:\.\d*)?$/;
          const fractionalDigits = normalized.split('.')[1]?.replace(/0+$/, '').length ?? 0;
          if (!pattern.test(normalized) || fractionalDigits > decimalsLimit) return;
          const removedZeroes = decimalNormalized.length - normalized.length;
          if (normalized !== raw && event.target.selectionStart !== null && event.target.selectionEnd !== null) {
            const map = (position: number) => {
              const withoutCommas = raw.includes('.')
                ? position - (raw.slice(0, position).match(/,/g)?.length ?? 0)
                : position;
              return position === 0 ? 0 : Math.max(raw.startsWith('-') ? 1 : 0, withoutCommas - removedZeroes);
            };
            const selection = {
              value: normalized,
              start: map(event.target.selectionStart),
              end: map(event.target.selectionEnd)
            };
            pendingSelection.current = selection;
            queueMicrotask(() => {
              if (pendingSelection.current === selection && inputRef.current?.value === selection.value) {
                inputRef.current.setSelectionRange(selection.start, selection.end);
                pendingSelection.current = null;
              }
            });
          }
          onValueChange?.(normalized || undefined);
        }}
        onFocus={() => {
          setFocused(true);
          syncSelection();
        }}
        onBlur={() => {
          setFocused(false);
          setCaret(null);
          setRangeSelected(false);
        }}
        onSelect={syncSelection}
        placeholder={placeholder}
        maxLength={maxLength}
        enterKeyHint="done"
        autoFocus={autoFocus}
        disabled={disabled}
        aria-invalid={invalid || !!error}
        aria-label={ariaLabel}
        data-testid={dataTestId}
      />
    ) : (
      <CurrencyInput
        ref={inputRef}
        className={classNames(
          amountClasses,
          'bg-transparent p-0 outline-none',
          controlLayout,
          stateClasses,
          showEstimate && 'opacity-0'
        )}
        value={value}
        onValueChange={onValueChange}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        placeholder={placeholder}
        transformRawValue={normalizeDecimalInput}
        disableGroupSeparators
        intlConfig={{ locale: getCurrentLocale().replace('_', '-'), numberingSystem: 'latn' }}
        // `disableGroupSeparators` only stops grouping in the *display*; the
        // library still derives a group separator from the ambient locale and
        // strips it from the raw input on every keystroke. On a `.`-group
        // locale (de-DE, pt-BR, …) that strips the dot our normalizer just
        // produced, undoing the fix. Passing "" doesn't help — the library
        // coalesces a falsy group separator back to the locale default — so
        // pin it to a space, which never collides with our "." decimal (#433).
        groupSeparator=" "
        decimalSeparator="."
        decimalsLimit={decimalsLimit}
        allowNegativeValue={allowNegativeValue}
        formatValueOnBlur={formatValueOnBlur}
        maxLength={maxLength}
        enterKeyHint="done"
        autoFocus={autoFocus}
        disabled={disabled}
        aria-invalid={invalid || !!error}
        aria-label={ariaLabel}
        data-testid={dataTestId}
      />
    );
    if (!overlaid) return control;
    return (
      <span
        data-tuck={groupLines ? 'figure' : undefined}
        className={classNames('relative grid min-w-0 grid-cols-[minmax(0,1fr)]', layoutClassName)}
      >
        {control}
        {preservePrecision && (
          <span
            ref={groupedMeasureRef}
            data-figure-width=""
            aria-hidden="true"
            className={classNames(amountClasses, 'invisible absolute left-0 top-0 whitespace-pre')}
          >
            {/* Per-character boxes, as the animated figure draws them (no kerning between them). */}
            {Array.from(groupedAmountText(value ?? '', group)).map((char, index) => (
              <span key={index} className="inline-block">
                {char}
              </span>
            ))}
          </span>
        )}
        {animatedFigure && (
          <AnimatedAmountText
            carry="amount"
            value={value ?? ''}
            group={group}
            caret={caret}
            centerEmptyCaret={centered}
            className={classNames(amountClasses, stateClasses, 'min-h-[1em] self-center [grid-area:1/1]')}
          />
        )}
        {showEstimate && (
          <span
            aria-hidden="true"
            className={classNames(amountClasses, stateClasses, 'pointer-events-none whitespace-nowrap [grid-area:1/1]')}
          >
            {unfocusedDisplayValue}
          </span>
        )}
      </span>
    );
  };

  return (
    <div className={classNames('flex flex-col', groupLines && 'relative', className)}>
      {label != null &&
        (typeof label === 'string' ? (
          <span data-tuck={linePart} className={groupLines ? `${captionType} text-ink` : amountCaptionClassName}>
            {label}
          </span>
        ) : (
          label
        ))}

      <div
        // Centred, the row carries the amount's size so the prefix's 0.6em scales with it.
        className={classNames(
          'flex cursor-text',
          tucked ? 'mt-0.75' : groupLines ? 'mt-0.5' : compact ? 'mt-1' : 'mt-3',
          centered
            ? classNames(
                'items-start justify-center',
                size === 'hero' ? heroAmountTextSize(figureValue) : amountTextSize(figureValue)
              )
            : groupLines
              ? // The full-size figure's height, so a longer, smaller one neither closes on the label nor moves the page.
                classNames('items-center', tucked ? 'min-h-12' : 'min-h-18')
              : 'items-baseline'
        )}
        onClick={event => {
          // The clear button in the row decides about the keyboard itself.
          if (event.target instanceof Element && event.target.closest('button')) return;
          inputRef.current?.focus();
        }}
      >
        {prefix != null && !loading && (
          <span
            aria-hidden="true"
            className={classNames(
              'font-heading font-bold leading-none text-muted',
              centered ? 'mr-0.5 mt-[0.1em] text-[0.6em]' : 'mr-1',
              !centered && figureSize
            )}
          >
            {prefix}
          </span>
        )}
        {loading ? (
          // Left-aligned, the skeleton takes the input's free width, so the unit control stays where it was.
          <div data-tuck={linePart} className={classNames('self-center', !centered && 'min-w-0 flex-1')}>
            <Skeleton
              tone={skeletonTone}
              className={classNames('rounded-xl', compact ? 'h-9 w-28' : tucked ? 'h-12 w-40' : 'h-14 w-40')}
            />
          </div>
        ) : centered ? (
          // An invisible copy of the value sizes the grid cell, so the input is exactly as wide as
          // what it holds and the prefix + number centre as one.
          <span
            className={classNames(
              'inline-grid min-w-0 grid-cols-[minmax(0,1fr)]',
              overflowing ? 'overflow-hidden' : 'px-0.5 -mx-0.5'
            )}
          >
            <span aria-hidden="true" className={classNames(amountClasses, 'invisible whitespace-pre [grid-area:1/1]')}>
              {preservePrecision
                ? // The animated figure sets each character in its own box, which drops kerning between
                  // them; the sizing copy is set the same way so the cell is as wide as what is drawn.
                  Array.from(figureValue || placeholder).map((char, index) => (
                    <span key={index} className="inline-block">
                      {char}
                    </span>
                  ))
                : figureValue || placeholder}
            </span>
            {input(CENTERED_INPUT_LAYOUT)}
          </span>
        ) : (
          input(INLINE_INPUT_LAYOUT)
        )}
        {showClear ? (
          <ClearFieldButton
            onClear={clear}
            data-tuck={groupLines ? 'clear' : undefined}
            // Centred, the button is the group's last item: one 44px slot, so a long amount scrolls
            // inside the (min-w-0) input rather than running under it.
            className={centered ? 'self-center' : 'ml-1 self-center'}
          />
        ) : centered && value && !loading ? (
          // Holds the button's slot while the field is disabled, so the centred amount does not move.
          <span aria-hidden="true" className="pointer-events-none h-11 w-11 shrink-0 self-center" />
        ) : null}
        {unitControl && (
          <div className="ml-2 shrink-0 self-center" onClick={event => event.stopPropagation()}>
            {unitControl}
          </div>
        )}
      </div>

      {secondary && !(error && errorInPlace) && (
        <div
          data-carry="fiat"
          data-tuck={linePart}
          className={classNames(!groupLines && 'pt-2', tucked && '-mt-0.5', centered && 'text-center')}
        >
          {secondary}
        </div>
      )}

      {error && errorInPlace ? (
        <p
          data-tuck={linePart}
          className={classNames(
            !groupLines && 'pt-2',
            tucked && secondary && '-mt-0.5',
            'font-heading text-base font-bold text-negative-ink',
            centered && 'text-center'
          )}
        >
          {error}
        </p>
      ) : error ? (
        <div className={classNames('flex items-center gap-2 pt-2', centered && 'justify-center')}>
          <Icon name={IconName.InformationFill} size="xs" fill="currentColor" className="shrink-0 text-negative-ink" />
          <span className="text-negative-ink text-sm">{error}</span>
        </div>
      ) : null}

      {helper && (!error || (errorInPlace && secondary)) ? (
        <div
          data-tuck={linePart}
          className={classNames('flex flex-col', !groupLines && 'pt-2', centered && 'items-center text-center')}
        >
          {helper}
        </div>
      ) : null}

      {showDivider && (
        <div
          data-testid="amount-token-divider"
          className={classNames('mt-3 h-2 rounded-full w-55', ACCENT_CLASSES[accent].bg)}
        />
      )}

      {/* 8px under the helper or error line when there is no divider between them, so the line
          does not sit on the token pill. */}
      {tokenSelector != null && (
        <div
          data-tuck={groupLines ? 'selector' : undefined}
          className={
            tucked ? 'absolute right-0 -top-2 max-w-3/5' : showDivider ? 'mt-4' : groupLines ? 'mt-4.5' : 'mt-2'
          }
        >
          {tokenSelector}
        </div>
      )}
    </div>
  );
};
