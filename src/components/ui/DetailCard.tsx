import React, { createContext, useContext, useId } from 'react';

import { AnimatePresence, motion } from 'framer-motion';

import { ReactComponent as ChevronDownIcon } from 'app/icons/v2/chevron-down-lucide.svg';
import { ReactComponent as ChevronRightIcon } from 'app/icons/v2/chevron-right-lucide.svg';
import { TokenLogo } from 'components/TokenLogo';
import { usePreset } from 'lib/animation';
import { hapticLight } from 'lib/mobile/haptics';
import { cn } from 'lib/ui/util';

import { DetailCardSurfaceContext } from './detail-card-surface';
import { HeaderRule } from './HeaderRule';
import { Pill } from './Pill';
import { outlineSurfaceClassName } from './surfaces';
import { useTravellingDisclosure } from './use-travelling-disclosure';

/** `sans` (default) is Inter; `heading` sets the whole card in Nunito with semibold row labels. */
export type DetailCardFace = 'sans' | 'heading';

const DetailCardFaceContext = createContext<DetailCardFace>('sans');

function detailLabelWeightClass(face: DetailCardFace, isPlain: boolean): string | false {
  return face === 'heading' ? 'font-semibold' : isPlain && 'font-extrabold';
}

// A row on the bare page has no card for a pressed fill to sit in, so its label and chevron take the
// accent while it is held; on a card the row keeps its pressed fill.
// The rules sit on the pressed button, never on a `group-active` or `peer-active` child: the build's CSS
// pass rewrites those selectors into ones that match nothing.
const pressedTintClass =
  'active:[&_[data-slot=label]]:text-accent-primary active:[&_[data-slot=chevron]]:stroke-accent-primary';
// The row with an (i) is pressed only through the button beside its content, never through the (i).
const coveredPressedTintClass =
  'active:[&~[data-slot=label]]:text-accent-primary active:[&~*_[data-slot=chevron]]:stroke-accent-primary';

export interface DetailRowAction {
  label: string;
  onClick: () => void;
  /** For an action that opens a sheet or menu. */
  'aria-haspopup'?: 'dialog' | 'menu';
  disabled?: boolean;
  'data-testid'?: string;
}

export interface DetailRowProps {
  label: string;
  /** The value. A long value (an address) wraps instead of truncating. */
  children: React.ReactNode;
  /** Secondary line under the value, e.g. a fee note. */
  sub?: React.ReactNode;
  /**
   * Rendered right after the label — an `InfoHint`, for a row whose explanation is a sentence.
   * A sentence belongs here rather than in `sub`: three wrapped lines under a value push the
   * rows apart and make the card read as prose.
   */
  info?: React.ReactNode;
  /** A tag after the label (a `Pill size="tag"`), on the label line. Never an action: that is `action`. */
  badge?: React.ReactNode;
  /** Inline action after the value, e.g. "Edit": a small selected `Pill`, whose tint ink clears 4.5:1 (Rule 6). */
  action?: DetailRowAction;
  /**
   * The token the value is an amount of: its logo is drawn just before the value. `faucetId` is the
   * faucet the amount is in (`undefined` draws the default mark, as `TokenLogo` does).
   */
  token?: { faucetId: string | undefined };
  /** Stack the value under the label, for values too long to sit beside it (e.g. a full address). */
  stacked?: boolean;
  /**
   * Tapping the row opens something (a sheet that changes the value): the whole row is a `button`
   * with the tap haptic and a trailing chevron, like a `ListRow` that navigates. Never with `action`.
   * With `info` the button covers the row under the (i), since one button cannot hold another; its
   * test id is the row's plus `-open`.
   */
  onClick?: () => void;
  /** With `onClick`, for a row that opens a sheet or menu. */
  'aria-haspopup'?: 'dialog' | 'menu';
  /** With `onClick`: the row stays drawn but cannot be tapped, like a disabled `ListRow`. */
  disabled?: boolean;
  className?: string;
  'data-testid'?: string;
}

/** One label/value row of a `DetailCard`. */
export const DetailRow = React.forwardRef<HTMLElement, DetailRowProps>(function DetailRow(
  {
    label,
    children,
    sub,
    info,
    token,
    badge,
    action,
    stacked = false,
    onClick,
    'aria-haspopup': ariaHasPopup,
    disabled,
    className,
    'data-testid': dataTestId
  },
  ref
) {
  const face = useContext(DetailCardFaceContext);
  const surface = useContext(DetailCardSurfaceContext);
  const isPlain = surface === 'plain';
  const id = useId();
  const labelId = `${id}-label`;
  const valueId = `${id}-value`;
  // The (i) stays its own button above the one that covers the row.
  const covered = onClick !== undefined && info != null;
  const content = (
    <>
      <span
        data-slot="label"
        className={cn(
          'flex shrink-0 items-center gap-0.5 text-body-sm text-muted',
          !stacked && 'min-w-20',
          detailLabelWeightClass(face, isPlain),
          'transition-colors'
        )}
      >
        {covered ? <span id={labelId}>{label}</span> : label}
        {covered ? <span className="relative z-10 -my-0.5 flex">{info}</span> : info}
        {badge != null && (
          // A box of its own with no leading, so the tag sets its height: an inherited line box grew the
          // 20px label line by a pixel under WebKit's metrics.
          <span data-slot="badge" className="ml-1 flex items-center leading-none">
            {badge}
          </span>
        )}
      </span>
      <div className={cn('flex min-w-0 flex-1 flex-col gap-1', stacked ? 'items-start' : 'items-end text-right')}>
        <div
          data-slot="value"
          id={covered ? valueId : undefined}
          className={cn('flex max-w-full items-center gap-2 text-value', 'text-ink', stacked && 'break-all')}
        >
          {token && <TokenLogo faucetId={token.faucetId} size="sm" className="shrink-0" />}
          {children}
          {action && (
            <Pill
              size="sm"
              tone="selected"
              onClick={action.onClick}
              aria-haspopup={action['aria-haspopup']}
              disabled={action.disabled}
              data-testid={action['data-testid']}
              className="shrink-0"
            >
              {action.label}
            </Pill>
          )}
          {onClick && (
            <ChevronRightIcon
              aria-hidden="true"
              data-slot="chevron"
              className="-mr-1 h-5 w-5 shrink-0 stroke-muted transition-colors"
            />
          )}
        </div>
        {sub && <span className="text-caption-heading text-muted">{sub}</span>}
      </div>
    </>
  );
  const classes = cn(
    'flex gap-x-4 gap-y-1',
    isPlain ? 'px-0 py-4' : 'px-4 py-3',
    stacked ? 'flex-col' : 'items-start',
    className
  );

  if (onClick && covered) {
    return (
      <div
        ref={ref as React.Ref<HTMLDivElement>}
        data-testid={dataTestId}
        className={cn(classes, 'relative isolate', disabled && 'opacity-50')}
      >
        <button
          type="button"
          aria-labelledby={`${labelId} ${valueId}`}
          aria-haspopup={ariaHasPopup}
          disabled={disabled}
          data-testid={dataTestId && `${dataTestId}-open`}
          onClick={() => {
            hapticLight();
            onClick();
          }}
          className={cn(
            'absolute inset-0 outline-none focus-visible:ring-2 focus-visible:ring-accent-primary focus-visible:ring-inset disabled:cursor-default',
            isPlain ? !disabled && coveredPressedTintClass : 'active:[&~[data-slot=press]]:bg-fill-pressed'
          )}
        />
        {!isPlain && <span aria-hidden="true" data-slot="press" className="absolute inset-0 -z-10 transition-colors" />}
        {content}
      </div>
    );
  }

  if (onClick) {
    return (
      <button
        ref={ref as React.Ref<HTMLButtonElement>}
        type="button"
        aria-haspopup={ariaHasPopup}
        disabled={disabled}
        data-testid={dataTestId}
        onClick={() => {
          hapticLight();
          onClick();
        }}
        className={cn(
          classes,
          'w-full text-left transition-colors',
          isPlain ? !disabled && pressedTintClass : 'active:bg-fill-pressed',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary focus-visible:ring-inset',
          'disabled:cursor-default disabled:opacity-50 disabled:active:bg-transparent'
        )}
      >
        {content}
      </button>
    );
  }

  return (
    <div ref={ref as React.Ref<HTMLDivElement>} data-testid={dataTestId} className={classes}>
      {content}
    </div>
  );
});

export interface DetailDisclosureProps {
  /** The row's title, in the label face but `ink`: it is a control, not a label. */
  title: string;
  /**
   * One caption under the title while the rows are hidden: the current state of what is inside,
   * so closing the disclosure never hides a choice the user made ("Public · In 7 days").
   */
  summary?: React.ReactNode;
  /** Draws the summary in `accent-tint-ink` rather than `muted`: a choice that departs from the default. */
  summaryEmphasis?: boolean;
  /**
   * `end` lays the header out like a `DetailRow`: the title in the muted label face, the summary as
   * the value on the right and `summarySub` under it, all top-aligned. Default `below`.
   */
  summaryPlacement?: 'below' | 'end';
  /**
   * With `summaryPlacement="end"`: `row` sets the title as a list row's (`text-row-title` `ink`) and quiets
   * the summary, for a card that is one fold and nothing else. Default `label`.
   */
  titleStyle?: 'label' | 'row';
  /** With `summaryPlacement="end"`: a muted line under the summary, like a row's `sub`. */
  summarySub?: React.ReactNode;
  /**
   * With `summaryPlacement="end"`, when the summary repeats values of the rows inside: they slide
   * between the two places instead of vanishing from one and appearing in the other. Mark each row's
   * copy with `<span data-travel="summary">` and `<span data-travel="summarySub">`.
   */
  travel?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The `DetailRow`s revealed when open. */
  children: React.ReactNode;
  className?: string;
  'data-testid'?: string;
}

/**
 * A `DetailCard` row that folds a few more rows under it ("Advanced options"): a header `button`
 * with a chevron that turns, `aria-expanded` and `aria-controls` on the region it reveals, and the
 * hidden rows sliding open on the `reveal` preset (instant under reduced motion). The rows inside
 * keep the card's hairlines and gutter; the header's summary keeps the state visible while closed.
 * With `travel` the summary's values slide into those rows instead (see `useTravellingDisclosure`).
 */
export const DetailDisclosure: React.FC<DetailDisclosureProps> = ({ travel = false, ...props }) =>
  travel ? <TravellingDetailDisclosure {...props} /> : <RevealDetailDisclosure {...props} />;

const TravellingDetailDisclosure: React.FC<Omit<DetailDisclosureProps, 'travel'>> = ({
  title,
  summary,
  summaryEmphasis = false,
  summarySub,
  open,
  onOpenChange,
  children,
  className,
  'data-testid': dataTestId
}) => {
  const regionId = useId();
  const face = useContext(DetailCardFaceContext);
  const isPlain = useContext(DetailCardSurfaceContext) === 'plain';
  const { rootRef, headerRef, regionRef, chevronRef, phase } = useTravellingDisclosure(open);
  const moving = phase === 'moving';
  return (
    <div
      ref={rootRef}
      data-testid={dataTestId}
      data-open={open}
      className={cn('relative', moving && '[&_[data-travel]]:invisible', className)}
    >
      <button
        ref={headerRef}
        type="button"
        aria-expanded={open}
        aria-controls={regionId}
        data-testid={dataTestId && `${dataTestId}-toggle`}
        onClick={() => {
          hapticLight();
          onOpenChange(!open);
        }}
        className={cn(
          'flex w-full items-start gap-x-4 text-left transition-colors',
          isPlain ? pressedTintClass : 'active:bg-fill-pressed',
          isPlain ? 'px-0 py-4' : 'px-4 py-3',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary focus-visible:ring-inset'
        )}
      >
        <span
          data-slot="label"
          className={cn('shrink-0 text-body-sm text-muted', detailLabelWeightClass(face, isPlain), 'transition-colors')}
        >
          {title}
        </span>
        <span
          data-slot="summary"
          data-testid={dataTestId && `${dataTestId}-summary`}
          className="flex min-w-0 flex-1 flex-col items-end gap-1 text-right"
        >
          {phase !== 'open' && summary && (
            <span
              data-travel="summary"
              className={cn('text-value', summaryEmphasis ? 'text-accent-tint-ink' : 'text-ink')}
            >
              {summary}
            </span>
          )}
          {phase !== 'open' && summarySub && (
            <span data-travel="summarySub" className="text-caption-heading text-muted">
              {summarySub}
            </span>
          )}
        </span>
        <span ref={chevronRef} aria-hidden="true" className="-mr-1 shrink-0">
          <ChevronDownIcon data-slot="chevron" className="h-5 w-5 stroke-muted transition-colors" />
        </span>
      </button>
      {phase !== 'closed' && (
        <div ref={regionRef} id={regionId} className={cn(moving && 'pointer-events-none overflow-hidden')}>
          <div className="divide-y divide-hairline border-t border-hairline">{children}</div>
        </div>
      )}
      {moving && (
        <span aria-hidden="true" className="pointer-events-none absolute inset-0">
          {summary && (
            <span data-traveller="summary" className="absolute top-0 right-0 text-value whitespace-nowrap">
              {summary}
            </span>
          )}
          {summarySub && (
            <span data-traveller="summarySub" className="absolute top-0 right-0 text-value whitespace-nowrap">
              {summarySub}
            </span>
          )}
        </span>
      )}
    </div>
  );
};

const RevealDetailDisclosure: React.FC<Omit<DetailDisclosureProps, 'travel'>> = ({
  title,
  summary,
  summaryEmphasis = false,
  summaryPlacement = 'below',
  titleStyle = 'label',
  summarySub,
  open,
  onOpenChange,
  children,
  className,
  'data-testid': dataTestId
}) => {
  const regionId = useId();
  const reveal = usePreset('reveal');
  const face = useContext(DetailCardFaceContext);
  const surface = useContext(DetailCardSurfaceContext);
  const isPlain = surface === 'plain';
  const atEnd = summaryPlacement === 'end';
  const asRow = atEnd && titleStyle === 'row';
  return (
    <div data-testid={dataTestId} data-open={open} className={className}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={regionId}
        data-testid={dataTestId && `${dataTestId}-toggle`}
        onClick={() => {
          hapticLight();
          onOpenChange(!open);
        }}
        className={cn(
          'flex w-full gap-x-4 text-left transition-colors',
          isPlain ? pressedTintClass : 'active:bg-fill-pressed',
          isPlain ? 'px-0 py-4' : asRow ? 'px-4 py-5' : 'px-4 py-3',
          atEnd && !asRow ? 'items-start' : 'items-center',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary focus-visible:ring-inset'
        )}
      >
        {atEnd ? (
          <>
            <span
              data-slot="label"
              className={cn(
                'shrink-0',
                asRow ? 'text-row-title text-ink' : ['text-body-sm text-muted', detailLabelWeightClass(face, isPlain)],
                'transition-colors'
              )}
            >
              {title}
            </span>
            <span
              data-testid={dataTestId && `${dataTestId}-summary`}
              className="flex min-w-0 flex-1 flex-col items-end gap-1 text-right"
            >
              {!open && summary && (
                <span
                  className={cn(
                    asRow ? 'text-caption-heading' : 'text-value',
                    summaryEmphasis ? 'text-accent-tint-ink' : asRow ? 'text-muted' : 'text-ink'
                  )}
                >
                  {summary}
                </span>
              )}
              {!open && summarySub && <span className="text-caption-heading text-muted">{summarySub}</span>}
            </span>
          </>
        ) : (
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span
              data-slot="label"
              className={cn('text-label text-ink', detailLabelWeightClass(face, isPlain), 'transition-colors')}
            >
              {title}
            </span>
            {!open && summary && (
              <span
                data-testid={dataTestId && `${dataTestId}-summary`}
                className={cn('text-caption', summaryEmphasis ? 'text-accent-tint-ink' : 'text-muted')}
              >
                {summary}
              </span>
            )}
          </span>
        )}
        <ChevronDownIcon
          data-slot="chevron"
          aria-hidden="true"
          className={cn(
            '-mr-1 h-5 w-5 shrink-0 stroke-muted transition-[transform,stroke] motion-reduce:transition-none',
            open && 'rotate-180'
          )}
        />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            key="rows"
            id={regionId}
            className="overflow-hidden"
            initial={reveal.initial}
            animate={reveal.animate}
            exit={reveal.exit}
            transition={reveal.transition}
          >
            {/* The same hairlines as the card around it, with one above the first hidden row. */}
            <div className="divide-y divide-hairline border-t border-hairline">{children}</div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

/**
 * Label/value rows. By default (`plain`) they sit flat on the page, edge to edge, with a hairline under
 * each, as on the Activity details page; `fill` and `outline` still draw them on a 16px-radius card.
 * `face="heading"` sets it in Nunito, as on the send and swap reviews.
 */
export const DetailCard: React.FC<{
  children: React.ReactNode;
  /** `plain`: no card at all, rows edge to edge on the page with a hairline between and under them. */
  surface?: 'fill' | 'outline' | 'plain';
  face?: DetailCardFace;
  /**
   * On `plain`, the 4px `HeaderRule` above the first row that separates the list from the page's header
   * or intro. `false` for a list that already sits under a rule of its own (Activity's sections).
   */
  rule?: boolean;
  className?: string;
  /** Classes for the rows' own parent, under the rule (a class that styles the rows as its children). */
  listClassName?: string;
}> = ({ children, surface = 'plain', face = 'sans', rule = true, className, listClassName }) => {
  const ruled = surface === 'plain' && rule;
  const list = (
    <div
      className={cn(
        'divide-y divide-hairline',
        surface !== 'plain' && cn('rounded-2xl', surface === 'outline' ? outlineSurfaceClassName : 'bg-fill'),
        face === 'heading' && 'face-heading',
        !ruled && className,
        listClassName
      )}
    >
      {children}
    </div>
  );
  return (
    <DetailCardSurfaceContext.Provider value={surface}>
      <DetailCardFaceContext.Provider value={face}>
        {ruled ? (
          // The rule and the rows share the caller's spacing classes, so a margin moves both.
          <div className={className}>
            <HeaderRule />
            {list}
          </div>
        ) : (
          list
        )}
      </DetailCardFaceContext.Provider>
    </DetailCardSurfaceContext.Provider>
  );
};
