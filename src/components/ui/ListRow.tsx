import React from 'react';

import { cva } from 'class-variance-authority';

import { ReactComponent as ChevronRightIcon } from 'app/icons/v2/chevron-right-lucide.svg';
import { ACCENT_CLASSES, type FlowAccent } from 'components/flow/accent';
import { UnreadDot } from 'components/ui/UnreadDot';
import { hapticLight } from 'lib/mobile/haptics';
import { cn } from 'lib/ui/util';
import { Link } from 'lib/woozie';

import { SelectionCheck } from './SelectionCheck';

interface ListRowBaseProps {
  title: React.ReactNode;
  /** Optional inline affordance (such as an `(i)` InfoHint) placed beside the truncated title without clipping its hit target. */
  titleInfo?: React.ReactNode;
  /** A 64px choice row: neutral inset dividers and a flow-tinted selected surface. */
  variant?: 'default' | 'choice';
  /** 13px `muted` line under the title. A row with one is 64px tall, 56px without. */
  subtitle?: React.ReactNode;
  /** Leading 40px visual, such as a `ContactAvatar`. */
  avatar?: React.ReactNode;
  /** Leading glyph, drawn in a 30px circle. Ignored when `avatar` is set. */
  icon?: React.ReactNode;
  /**
   * Marks the row unread: a dot in the row's own left margin, ahead of the leading visual, so the
   * title column stays put between a read row and an unread one. Needs `unreadLabel`.
   */
  unread?: boolean;
  /** What assistive tech hears for the unread dot. Required whenever `unread` can be true. */
  unreadLabel?: string;
  /** Trailing `muted` value, such as the current language. */
  value?: React.ReactNode;
  /** Trailing control, such as a `Toggle`. */
  trailing?: React.ReactNode;
  /**
   * A selectable row: `true` shows the check, and the row reports `aria-pressed`. Leave undefined
   * on a row that is not a choice.
   */
  checked?: boolean;
  /**
   * A tapped toggle row whose `trailing` element, such as a `CheckboxIndicator`, shows the state:
   * the row reports it as `aria-pressed` and draws nothing itself. Never pass it with `checked`.
   */
  pressed?: boolean;
  /** Shows the chevron of a row that navigates. On by default for `to` and `href`. */
  chevron?: boolean;
  /** Tapping the row: renders a `button`, with the tap haptic. */
  onClick?: () => void;
  /** An in-wallet route: renders the wallet's `Link` (haptic and analytics come with it). */
  to?: string;
  /** A page outside the wallet, opened in a new tab. */
  href?: string;
  /**
   * The id of the control in `trailing` (a switch): the row renders as its `label`, so tapping
   * anywhere on the row flips it. The control brings its own haptic, so the row adds none.
   */
  htmlFor?: string;
  /**
   * A choice in a `radiogroup` (a tapped row with `checked`): announced as a radio with
   * `aria-checked` rather than as a pressed toggle, which a single-select list is not.
   */
  radio?: boolean;
  /** Tapped rows only: roving focus in a radiogroup sets it per row. */
  tabIndex?: number;
  /** Tapped rows only, e.g. arrow keys moving focus through a radiogroup. */
  onKeyDown?: React.KeyboardEventHandler<HTMLButtonElement>;
  /**
   * Tapped rows only: `false` leaves the tap haptic to the caller, for a row whose tap can be
   * refused (a second tap on a choice that already left the page).
   */
  haptic?: boolean;
  /**
   * Paints the row's chrome in a flow's colour: the leading glyph and its circle, the chevron, the
   * check of a selected row and the hairline above the row. The title, subtitle and value stay
   * `ink`/`muted`, which is what keeps the row readable — an accent is under 4.5:1 as text.
   * Undefined leaves the neutral row.
   */
  accent?: FlowAccent;
  /** Layout only (margins). */
  className?: string;
  'aria-label'?: string;
  'data-testid'?: string;
  /**
   * Extra `data-*` attributes on the row element, for a harness that addresses a row by its value
   * rather than by a fixed testid — Explore's app rows all share one testid and carry the app's
   * url here.
   */
  dataAttributes?: Record<`data-${string}`, string>;
}

type Leading = 'none' | 'avatar' | 'icon';

const rowVariants = cva(
  [
    'relative flex w-full items-center gap-3 px-4 text-left',
    // The hairline above every row but the first, starting after the leading visual.
    'before:absolute before:top-0 before:right-0 before:h-px before:bg-hairline first:before:hidden'
  ],
  {
    variants: {
      variant: { default: '', choice: '' },
      // 16px padding + the visual + the 12px gap.
      leading: {
        none: 'before:left-4',
        avatar: 'before:left-[68px]',
        icon: 'before:left-[58px]'
      },
      size: {
        default: 'min-h-16 py-3',
        compact: 'min-h-14 py-2'
      },
      interactive: {
        true: [
          'cursor-pointer transition-colors active:bg-fill-pressed',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary focus-visible:ring-inset',
          'disabled:cursor-default disabled:opacity-50 disabled:active:bg-transparent'
        ],
        false: ''
      }
    },
    defaultVariants: { leading: 'none', size: 'default', interactive: false, variant: 'default' }
  }
);

const CHOICE_FOCUS: Record<FlowAccent, string> = {
  brand: 'focus-visible:ring-accent-primary',
  send: 'focus-visible:ring-accent-send',
  receive: 'focus-visible:ring-accent-receive',
  earn: 'focus-visible:ring-accent-earn',
  swap: 'focus-visible:ring-accent-swap',
  perps: 'focus-visible:ring-accent-perps',
  predictions: 'focus-visible:ring-accent-predictions',
  packet: 'focus-visible:ring-accent-packet',
  borrow: 'focus-visible:ring-accent-borrow'
};

const CHOICE_AFTER_FOCUS: Record<FlowAccent, string> = {
  brand: 'focus-visible:after:ring-accent-primary',
  send: 'focus-visible:after:ring-accent-send',
  receive: 'focus-visible:after:ring-accent-receive',
  earn: 'focus-visible:after:ring-accent-earn',
  swap: 'focus-visible:after:ring-accent-swap',
  perps: 'focus-visible:after:ring-accent-perps',
  predictions: 'focus-visible:after:ring-accent-predictions',
  packet: 'focus-visible:after:ring-accent-packet',
  borrow: 'focus-visible:after:ring-accent-borrow'
};

/**
 * One row of a `ListGroup`: a leading avatar or icon, a 16px title over a 13px `muted` subtitle,
 * then a trailing value, control, check or chevron. It is a `button` when tapped, the wallet
 * `Link` for a route, an anchor for an outside page, and a plain `div` otherwise.
 */
/**
 * `disabled` is meaningful only on a TAPPED row, and the type says so rather than accepting it and
 * ignoring it. The native attribute on the `button` branch blocks activation, removes the row from
 * the tab order and matches the `disabled:` classes. On a `htmlFor` row none of that holds: the
 * control lives INSIDE the label, so the implicit label association survives whatever the row does,
 * a `<label>` can never match `:disabled`, and React queues a checkbox's `onChange` from the click
 * before any ancestor handler runs. The only thing that can disable that control is the control
 * itself, so the caller disables its own `trailing`.
 */
export type ListRowProps = ListRowBaseProps & ({ disabled?: undefined } | { disabled: boolean; onClick: () => void });

export const ListRow = React.forwardRef<HTMLButtonElement, ListRowProps>(function ListRow(
  {
    title,
    titleInfo,
    variant = 'default',
    subtitle,
    avatar,
    icon,
    unread,
    unreadLabel,
    value,
    trailing,
    checked,
    pressed,
    chevron,
    onClick,
    to,
    href,
    htmlFor,
    disabled,
    radio,
    tabIndex,
    onKeyDown,
    haptic = true,
    accent,
    className,
    'aria-label': ariaLabel,
    'data-testid': dataTestId,
    dataAttributes
  },
  ref
) {
  const leading: Leading = avatar ? 'avatar' : icon ? 'icon' : 'none';
  const interactive = Boolean(onClick || to || href || htmlFor);
  const splitInteractive = interactive && titleInfo !== undefined;
  const showChevron = chevron ?? Boolean(to || href);
  const tone = accent ? ACCENT_CLASSES[accent] : null;
  // A choice row says so, so a plain group can give its selection tile room past the row's content.
  const rowData = variant === 'choice' ? { ...dataAttributes, 'data-variant': 'choice' } : dataAttributes;
  const classes = cn(
    rowVariants({
      leading,
      variant,
      size: subtitle || variant === 'choice' ? 'default' : 'compact',
      interactive: interactive && !splitInteractive
    }),
    // Choices keep neutral rules; flow color belongs to their selection and keyboard focus. The
    // selection (and a press) is a rounded 16px tile, so the rules that would touch it, its own and
    // the next row's, step aside rather than cut into its corners.
    variant === 'choice'
      ? [
          'rounded-2xl',
          checked && [tone?.tint ?? 'bg-fill-pressed', 'before:hidden [&+*]:before:hidden'],
          !splitInteractive && CHOICE_FOCUS[accent ?? 'brand']
        ]
      : tone?.rule,
    splitInteractive && disabled && 'opacity-50',
    className
  );

  const titleNode = (
    <span data-slot="title" className={cn('truncate text-row-title text-ink', splitInteractive && 'relative z-10')}>
      {title}
    </span>
  );

  const overlayClasses = cn(
    'flex min-w-0 cursor-pointer items-center text-left',
    "after:absolute after:inset-0 after:transition-colors after:content-[''] active:after:bg-fill-pressed",
    'focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset',
    'disabled:cursor-default disabled:active:after:bg-transparent',
    variant === 'choice'
      ? ['after:rounded-2xl', CHOICE_AFTER_FOCUS[accent ?? 'brand']]
      : 'focus-visible:after:ring-accent-primary'
  );

  let primaryInteractive: React.ReactNode = null;
  if (splitInteractive) {
    if (to) {
      primaryInteractive = (
        <Link to={to} testID={dataTestId} aria-label={ariaLabel} className={overlayClasses}>
          {titleNode}
        </Link>
      );
    } else if (href) {
      primaryInteractive = (
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          onClick={() => hapticLight()}
          aria-label={ariaLabel}
          className={overlayClasses}
        >
          {titleNode}
        </a>
      );
    } else if (htmlFor) {
      primaryInteractive = (
        <label htmlFor={htmlFor} aria-label={ariaLabel} className={overlayClasses}>
          {titleNode}
        </label>
      );
    } else if (onClick) {
      primaryInteractive = (
        <button
          ref={ref}
          type="button"
          onClick={() => {
            if (haptic) hapticLight();
            onClick();
          }}
          onKeyDown={onKeyDown}
          tabIndex={tabIndex}
          disabled={disabled}
          role={radio ? 'radio' : undefined}
          aria-checked={radio ? Boolean(checked) : undefined}
          aria-pressed={radio ? undefined : (checked ?? pressed)}
          aria-label={ariaLabel}
          className={overlayClasses}
        >
          {titleNode}
        </button>
      );
    }
  }

  const slotOverlay = splitInteractive ? 'pointer-events-none relative z-10' : undefined;

  const content = (
    <>
      <UnreadDot
        unread={Boolean(unread)}
        label={unreadLabel ?? ''}
        data-testid="list-row-unread"
        className={splitInteractive ? 'z-10' : undefined}
      />
      {avatar ? (
        <span className={cn('flex h-10 w-10 shrink-0 items-center justify-center', slotOverlay)}>{avatar}</span>
      ) : (
        icon && (
          <span
            aria-hidden="true"
            data-slot="icon"
            className={cn(
              'flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full bg-page text-ink [&>svg]:h-4 [&>svg]:w-4',
              tone && [tone.tint, tone.text],
              slotOverlay
            )}
          >
            {icon}
          </span>
        )
      )}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        {titleInfo !== undefined ? (
          <span className="flex min-w-0 items-center gap-0.5">
            {splitInteractive ? primaryInteractive : titleNode}
            {splitInteractive ? (
              <span className="relative z-10 flex shrink-0 items-center">{titleInfo}</span>
            ) : (
              titleInfo
            )}
          </span>
        ) : (
          titleNode
        )}
        {subtitle && <span className={cn('truncate text-caption text-muted', slotOverlay)}>{subtitle}</span>}
      </span>
      {value !== undefined && <span className={cn('shrink-0 text-body-sm text-muted', slotOverlay)}>{value}</span>}
      {trailing !== undefined && (
        <span className={cn('flex shrink-0 items-center', splitInteractive && 'relative z-10')}>{trailing}</span>
      )}
      {checked &&
        (splitInteractive ? (
          <span className="pointer-events-none relative z-10 flex shrink-0">
            <SelectionCheck accent={accent} />
          </span>
        ) : (
          <SelectionCheck accent={accent} />
        ))}
      {showChevron && (
        <ChevronRightIcon
          data-slot="chevron"
          aria-hidden="true"
          className={cn('h-5 w-5 shrink-0 stroke-muted', tone?.stroke, slotOverlay)}
        />
      )}
    </>
  );

  if (splitInteractive) {
    return (
      <div data-testid={dataTestId} className={cn(classes, 'relative')} {...rowData}>
        {content}
      </div>
    );
  }

  if (to) {
    return (
      <Link
        to={to}
        testID={dataTestId}
        data-testid={dataTestId}
        aria-label={ariaLabel}
        className={classes}
        {...rowData}
      >
        {content}
      </Link>
    );
  }

  if (href) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        onClick={() => hapticLight()}
        aria-label={ariaLabel}
        data-testid={dataTestId}
        className={classes}
        {...rowData}
      >
        {content}
      </a>
    );
  }

  if (htmlFor) {
    return (
      <label htmlFor={htmlFor} aria-label={ariaLabel} data-testid={dataTestId} className={classes} {...rowData}>
        {content}
      </label>
    );
  }

  if (onClick) {
    return (
      <button
        ref={ref}
        type="button"
        onClick={() => {
          if (haptic) hapticLight();
          onClick();
        }}
        onKeyDown={onKeyDown}
        tabIndex={tabIndex}
        disabled={disabled}
        role={radio ? 'radio' : undefined}
        aria-checked={radio ? Boolean(checked) : undefined}
        aria-pressed={radio ? undefined : (checked ?? pressed)}
        aria-label={ariaLabel}
        data-testid={dataTestId}
        className={classes}
        {...rowData}
      >
        {content}
      </button>
    );
  }

  return (
    <div aria-label={ariaLabel} data-testid={dataTestId} className={classes} {...rowData}>
      {content}
    </div>
  );
});
