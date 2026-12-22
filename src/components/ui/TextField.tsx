import React, {
  forwardRef,
  InputHTMLAttributes,
  ReactNode,
  TextareaHTMLAttributes,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState
} from 'react';

import { cva } from 'class-variance-authority';
import { motion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

// The svg module directly, never the `app/icons/v2` barrel: TextField is imported by almost
// every screen, and the barrel's module graph evaluates ahead of a suite's own module
// mock factories — Developer settings reads `MIDEN_NETWORK_NAME` out of one of them.
import { ReactComponent as EyeOffIcon } from 'app/icons/v2/eye-off.svg';
import { usePreset } from 'lib/animation';
import type { UiEvidenceInput } from 'lib/telemetry/ui-producer-diagnostics';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import { UserErrorId } from 'lib/telemetry/user-visible-error';
import { clearFieldValue } from 'lib/ui/clear-field';
import { handleSecretCopyEvent, selectedFieldText } from 'lib/ui/secret-clipboard';
import { cn } from 'lib/ui/util';

import { ClearFieldButton } from './ClearFieldButton';

/** The element a `TextField` ref resolves to — an `<input>` or a `<textarea>`, chosen by `multiline`. */
export type TextFieldElement = HTMLInputElement | HTMLTextAreaElement;

/**
 * Keyboard text assist for a password field with a show toggle. Shown, the field is type="text",
 * where phone keyboards capitalize the first letter, autocorrect and learn what is typed (browsers
 * turn all three off only on type="password"). A password typed while shown could then be set or
 * submitted with a capital the user did not type, and come back later as a keyboard suggestion.
 * Spread it on every field whose `type` toggles between 'password' and 'text'.
 */
export const PASSWORD_TEXT_ASSIST = { autoCapitalize: 'none', autoCorrect: 'off', spellCheck: false } as const;

// The native attributes both tags share. `onChange`/`value`/`defaultValue` are redeclared below
// against the shared element type instead of the per-tag event types the two native interfaces
// disagree on, and `size` is dropped because `<input>`'s numeric `size` and `<textarea>`'s enum
// `size` variant name collide with nothing we want to expose here.
type SharedFieldAttrs = Omit<
  InputHTMLAttributes<HTMLInputElement> & TextareaHTMLAttributes<HTMLTextAreaElement>,
  'onChange' | 'onFocus' | 'onBlur' | 'onCopy' | 'value' | 'defaultValue' | 'size'
>;

export interface TextFieldProps extends SharedFieldAttrs {
  /** Identifies the displayed error for reporting; null marks a display that is not an error. */
  errorId?: UserErrorId | null;
  errorDiagnostics?: UiEvidenceInput;
  value?: string;
  defaultValue?: string;
  onChange?: (event: React.ChangeEvent<TextFieldElement>) => void;
  onFocus?: (event: React.FocusEvent<TextFieldElement>) => void;
  onBlur?: (event: React.FocusEvent<TextFieldElement>) => void;
  onCopy?: (event: React.ClipboardEvent<TextFieldElement>) => void;
  /** 13px bold `muted` label above the field, associated to it via `htmlFor`/`id`. */
  label?: ReactNode;
  /** `md` draws the label as the 16px section label (`text-row-title`, Nunito) instead of the 13px one. */
  labelSize?: 'sm' | 'md';
  /** Helper copy below the field. Hidden while `error` is set. */
  hint?: ReactNode;
  /** Error copy below the field: switches the field to a `negative` ring and renders as `role="alert"`. */
  error?: ReactNode;
  /** testid for the error message, independent of the field's own `data-testid`. */
  errorTestId?: string;
  /** 16px-radius auto-height box on `fill`, instead of the 52px pill. */
  multiline?: boolean;
  /** Single-line only: `sm` is the compact 40px pill for a value that sits inside a detail row. */
  size?: 'md' | 'sm';
  /** Pills (Paste, Scan, a unit, …) inside the field, on `page`. */
  trailing?: ReactNode;
  /** Single-line only: a short `muted` prefix inside the field before the text, such as a seed word's number. */
  leading?: ReactNode;
  /**
   * Key material: cover the value whenever the field is not focused, and give up focus after
   * `SECRET_REVEAL_MS` or as soon as the window loses it. A private key typed, pasted or revealed
   * is on screen only while someone is deliberately looking at it. A copy out of the field goes
   * through the secret clipboard.
   */
  secret?: boolean;
  /**
   * `false` keeps every other `secret` guard but drops the cover and the `SECRET_REVEAL_MS` focus
   * timer, for a caller whose own mask decides when the value is on screen. Defaults to true.
   */
  secretCover?: boolean;
  /**
   * `false` keeps the clear button off a field that would otherwise offer it. A field offers one
   * while it holds a value it can edit, unless it has a `trailing` action, is a password or is `secret`.
   */
  clearable?: boolean;
  containerClassName?: string;
  'data-testid'?: string;
}

/** How long a revealed secret stays revealed before the field hands focus back. */
export const SECRET_REVEAL_MS = 30_000;

/**
 * The cover over a `secret` field's value while nobody is looking at it. Its own component so
 * that `TextField` — which almost every screen renders — does not pull `useTranslation` into
 * every one of their tests for a string only key material ever shows.
 *
 * Over the field, not instead of it: the value stays where it is, so a tap lands the caret where
 * it was aimed. Frosted rather than dimmed, because the job is to make characters unreadable,
 * which a `scrim` would not do.
 */
const SecretCover: React.FC<{ multiline: boolean; onReveal: () => void }> = ({ multiline, onReveal }) => {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-hidden="true"
      data-slot="secret-cover"
      onClick={onReveal}
      className={cn(
        'absolute inset-0 flex cursor-text flex-col items-center justify-center gap-1',
        'bg-page/60 [backdrop-filter:blur(8px)] [-webkit-backdrop-filter:blur(8px)]',
        multiline ? 'rounded-lg-token' : 'rounded-full'
      )}
    >
      <EyeOffIcon aria-hidden="true" className="h-5 w-5 text-muted" />
      <span className="text-caption text-muted">{t('clickToRevealField')}</span>
    </button>
  );
};

const fieldVariants = cva('relative flex w-full bg-fill text-ink transition-shadow duration-150', {
  variants: {
    multiline: {
      true: 'flex-col items-stretch gap-2 rounded-lg-token px-4 py-3',
      false: 'items-center rounded-full'
    },
    // Single-line only: the 52px pill, or the compact 40px one a detail row's value slot can hold.
    size: {
      md: '',
      sm: ''
    },
    invalid: {
      // The error ring always shows; the quiet ring only shows once the field has focus. Both are
      // inset: a field fills its column edge to edge, so an outer ring is clipped by any scrolling
      // or overflow-hidden parent (New contact's form cut the ring off at both sides).
      true: 'ring-2 ring-inset ring-status-negative',
      false: 'focus-within:ring-2 focus-within:ring-inset focus-within:ring-accent-primary'
    }
  },
  compoundVariants: [
    { multiline: false, size: 'md', class: 'h-[52px] px-4' },
    { multiline: false, size: 'sm', class: 'h-10 px-3' }
  ],
  defaultVariants: { multiline: false, invalid: false, size: 'md' }
});

/**
 * The wallet's one text field: a `muted` label above, a pill (single-line) or a 16px-radius box
 * (`multiline`) on `fill`, an optional trailing slot for pills sitting on `page` inside the field,
 * and a hint or an error line below — the error switching the field to a negative ring and
 * announcing itself via `role="alert"`. Replaces `Input` and `FormField`.
 */
export const TextField = forwardRef<TextFieldElement, TextFieldProps>(
  (
    {
      value,
      defaultValue,
      onChange,
      label,
      labelSize = 'sm',
      hint,
      error,
      errorId: userErrorId,
      errorDiagnostics,
      errorTestId,
      multiline,
      size = 'md',
      trailing,
      leading,
      secret,
      secretCover = true,
      clearable = true,
      containerClassName,
      className,
      id,
      rows,
      type,
      onFocus,
      onBlur,
      onCopy,
      // Mirrors `FormField`, which has defaulted this since it was written. A vault secret must
      // not be offered to the browser password manager, and `off` is overridden by browsers on
      // password-TYPE inputs, so a password field needs `new-password` specifically. Callers here
      // toggle visibility by flipping `type` between 'password' and 'text', and that is exactly
      // why the condition reads the type rather than a "is this secret" flag: revealed, the field
      // is type=text, where plain `off` IS honoured. A caller that wants autofill still overrides.
      autoComplete = type === 'password' ? 'new-password' : 'off',
      spellCheck,
      autoCorrect,
      autoCapitalize,
      'data-testid': dataTestId,
      ...rest
    },
    forwardedRef
  ) => {
    useUserVisibleError(error ? userErrorId : null, 'field', undefined, errorDiagnostics);
    const errorReveal = usePreset('reveal');
    const errorFade = usePreset('fade');
    const autoId = useId();
    const fieldId = id ?? autoId;
    const hintId = `${fieldId}-hint`;
    const errorId = `${fieldId}-error`;
    const invalid = Boolean(error);
    const describedBy = error ? errorId : hint ? hintId : undefined;

    // The cover needs to know whether there is anything to hide. A controlled field says so
    // directly; an uncontrolled one (a `register`ed field) has no prop that tracks its live value,
    // so we mirror it ourselves, seeded from defaultValue and updated on every change.
    const fieldRef = useRef<TextFieldElement | null>(null);
    const [focused, setFocused] = useState(false);
    const [uncontrolledValue, setUncontrolledValue] = useState(defaultValue ?? '');
    const hasValue = value !== undefined ? value !== '' : uncontrolledValue !== '';
    const covered = Boolean(secret) && secretCover && hasValue && !focused;
    // One trailing action per field, and none that erases a password or key material in one tap.
    const showClear =
      clearable && hasValue && !trailing && type !== 'password' && !secret && !rest.disabled && !rest.readOnly;

    // A revealed secret gives itself back: after half a minute, or the moment the window goes
    // away (a screenshot, a task switch, another app on top). A mobile app switch can hide the
    // document without blurring the window, and the app-switcher snapshot is taken then. The window
    // listeners live as long as the secret, not the focus: Chromium fires the field's focusout
    // before the window blur, and would hand the still-active field its focus back on return.
    useEffect(() => {
      if (!secret) return undefined;
      const hide = () => {
        if (fieldRef.current && document.activeElement === fieldRef.current) fieldRef.current.blur();
      };
      const hideIfHidden = () => {
        if (document.visibilityState === 'hidden') hide();
      };
      window.addEventListener('blur', hide);
      window.addEventListener('pagehide', hide);
      document.addEventListener('visibilitychange', hideIfHidden);
      return () => {
        window.removeEventListener('blur', hide);
        window.removeEventListener('pagehide', hide);
        document.removeEventListener('visibilitychange', hideIfHidden);
      };
    }, [secret]);

    useEffect(() => {
      if (!secret || !secretCover || !focused) return undefined;
      const timer = setTimeout(() => fieldRef.current?.blur(), SECRET_REVEAL_MS);
      return () => clearTimeout(timer);
    }, [secret, secretCover, focused]);

    // Autofill, form memory, spellcheck and autocorrect would each hand key material to something
    // outside the field (a saved-form store, a dictionary, a spelling service).
    const textAssist = secret
      ? { autoComplete: 'off', spellCheck: false, autoCorrect: 'off', autoCapitalize: 'none' }
      : { autoComplete, spellCheck, autoCorrect, autoCapitalize };

    // A single callback ref forwarded to whichever tag renders, so the caller's ref (typed as the
    // union) can be handed straight to a concrete `<input>`/`<textarea>` ref prop without `as`.
    const setRef = useCallback(
      (node: TextFieldElement | null) => {
        fieldRef.current = node;
        if (typeof forwardedRef === 'function') forwardedRef(node);
        else if (forwardedRef) forwardedRef.current = node;
      },
      [forwardedRef]
    );

    const handleCopy = useCallback(
      (event: React.ClipboardEvent<TextFieldElement>) => {
        onCopy?.(event);
        if (secret) handleSecretCopyEvent(event.nativeEvent, selectedFieldText(event.currentTarget));
      },
      [onCopy, secret]
    );

    const handleChange = useCallback(
      (event: React.ChangeEvent<TextFieldElement>) => {
        setUncontrolledValue(event.target.value);
        onChange?.(event);
      },
      [onChange]
    );

    const handleFocus = useCallback(
      (event: React.FocusEvent<TextFieldElement>) => {
        setFocused(true);
        onFocus?.(event);
      },
      [onFocus]
    );

    const handleBlur = useCallback(
      (event: React.FocusEvent<TextFieldElement>) => {
        setFocused(false);
        onBlur?.(event);
      },
      [onBlur]
    );

    const clearField = useCallback(() => clearFieldValue(fieldRef.current), []);

    const fieldClassName = cn(
      // 16px minimum: anything smaller makes iOS zoom the page on focus.
      'w-full min-w-0 resize-none bg-transparent text-body text-ink outline-none',
      'placeholder:text-muted focus:placeholder:text-transparent',
      // The multi-line clear button floats over the end of the first line.
      multiline && showClear && 'pr-7',
      className
    );

    const trailingSlot = trailing ? (
      <div className={cn('flex shrink-0 flex-wrap items-center gap-1.5', !multiline && 'ml-2')}>{trailing}</div>
    ) : null;

    return (
      <div className={cn('flex w-full flex-col gap-1.5', containerClassName)}>
        {label && (
          <label htmlFor={fieldId} className={cn(labelSize === 'md' ? 'text-row-title' : 'text-label', 'text-muted')}>
            {label}
          </label>
        )}

        <div className={fieldVariants({ multiline: Boolean(multiline), invalid, size })}>
          {multiline ? (
            <textarea
              ref={setRef}
              id={fieldId}
              rows={rows ?? 2}
              value={value}
              defaultValue={defaultValue}
              onChange={handleChange}
              onFocus={handleFocus}
              onBlur={handleBlur}
              onCopy={handleCopy}
              aria-invalid={invalid}
              aria-describedby={describedBy}
              {...textAssist}
              data-testid={dataTestId}
              className={fieldClassName}
              {...rest}
            />
          ) : (
            <>
              {leading && (
                <span aria-hidden="true" className="mr-2 shrink-0 text-body text-muted tabular-nums">
                  {leading}
                </span>
              )}
              <input
                ref={setRef}
                id={fieldId}
                type={type}
                value={value}
                defaultValue={defaultValue}
                onChange={handleChange}
                onFocus={handleFocus}
                onBlur={handleBlur}
                onCopy={handleCopy}
                aria-invalid={invalid}
                aria-describedby={describedBy}
                {...textAssist}
                data-testid={dataTestId}
                className={fieldClassName}
                {...rest}
              />
            </>
          )}

          {trailingSlot}

          {showClear && (
            <ClearFieldButton onClear={clearField} className={multiline ? 'absolute right-1 top-0.5' : '-mr-3 ml-1'} />
          )}

          {covered && <SecretCover multiline={Boolean(multiline)} onReveal={() => fieldRef.current?.focus()} />}
        </div>

        {/* An error with no hint to replace opens its own height (`reveal`), so the content below
            is moved rather than jumped. One that takes a hint's place only fades in: the line was
            already there. A cleared error is gone at once. */}
        {!hint && error ? (
          <motion.div
            className="overflow-hidden"
            initial={errorReveal.initial}
            animate={errorReveal.animate}
            transition={errorReveal.transition}
          >
            <p
              id={errorId}
              role="alert"
              data-testid={errorTestId}
              className="text-caption wrap-break-word text-negative-ink"
            >
              {error}
            </p>
          </motion.div>
        ) : null}
        {!hint ? null : error ? (
          <motion.p
            id={errorId}
            role="alert"
            data-testid={errorTestId}
            className="text-caption wrap-break-word text-negative-ink"
            initial={errorFade.initial}
            animate={errorFade.animate}
            transition={errorFade.transition}
          >
            {error}
          </motion.p>
        ) : (
          <p id={hintId} className="text-caption text-muted">
            {hint}
          </p>
        )}
      </div>
    );
  }
);

TextField.displayName = 'TextField';

export default TextField;
