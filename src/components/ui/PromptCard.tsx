import React, { FC, useLayoutEffect, useRef, useState } from 'react';

import classNames from 'clsx';
import { motion, useReducedMotion } from 'framer-motion';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { hapticLight } from 'lib/mobile/haptics';
import type { UiEvidenceInput } from 'lib/telemetry/ui-producer-diagnostics';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import { UserErrorId } from 'lib/telemetry/user-visible-error';

import { Card } from './Card';
import { usePromptSlideDismiss } from './prompt-slide-active';

/** `receive`: money waiting for the wallet, on the Receive tint with its ink. `warning`: something to
 *  do for the wallet's safety (back up the recovery phrase), on the sand tint with its ink. */
export type PromptCardVariant = 'default' | 'warning' | 'critical' | 'receive';
export type PromptCardStatus = 'idle' | 'loading' | 'success' | 'failure';

/**
 * Full-card takeover state: a big centered icon-tile + label lockup (e.g.
 * "Funding" while the faucet mints, "Funded!" when it lands) that replaces
 * the title/body/CTA row.
 */
export interface PromptCardHero {
  icon: IconName;
  label: string;
  subLabel?: string;
  tone: 'accent' | 'positive';
}

export interface PromptCardProps {
  /** Identifies the displayed error for reporting; null marks a display that is not an error. */
  errorId?: UserErrorId | null;
  errorDiagnostics?: UiEvidenceInput;
  title: string;
  body?: string;
  /**
   * A figure that belongs on the body line and has to be READ, not scanned past — the money
   * waiting behind the card. Rendered at the end of the line in the value style on `ink`, so it
   * stands out from the `muted` words beside it. Kept out of `body` on purpose: a number
   * interpolated into a translated sentence cannot be styled differently from the sentence.
   */
  bodyValue?: string;
  variant?: PromptCardVariant;
  icon?: IconName;
  /** The icon on a solid accent bubble in white, for a card that carries a brand mark. */
  solidIcon?: boolean;
  /**
   * `outline` (default), or `chunky`: the card stands on a solid edge and sinks onto it when pressed,
   * like Home's Deposit and Withdraw keys.
   */
  surface?: 'outline' | 'chunky';
  hero?: PromptCardHero;
  /**
   * The card action. Keyboard focus stays in the card when this swaps in a hero only
   * if the hero is scheduled before the handler's first await: the render it causes
   * is committed synchronously, and a later one no longer knows the tap moved focus.
   * The one exception is a confirm sheet the action asks first: the card is that
   * sheet's focus fallback once the hero has replaced the button (AlertSheet).
   */
  onClick?: () => void;
  actionLabel?: string;
  onAction?: () => void;
  actionDisabled?: boolean;
  status?: PromptCardStatus;
  onDismiss?: () => void;
  className?: string;
  /**
   * Optional E2E hook, forwarded to the card root. The card is generic, so
   * without one every prompt looks identical in the DOM and no test can assert
   * that a PARTICULAR prompt surfaced. Set by specific callers.
   */
  'data-testid'?: string;
  /** Optional E2E hook for the CTA button, which the root's id cannot reach. */
  actionTestId?: string;
}

const CardActionButton: FC<{ className?: string; children?: React.ReactNode }> = ({ className, children }) => (
  <button type="button" data-card-action className={className}>
    {children}
  </button>
);

/**
 * The tone of an icon bubble: the accent for anything neutral or in progress, the status green for
 * a finished one, the status red for a failed one.
 */
type PromptIconTone = 'accent' | 'solid' | 'positive' | 'negative' | 'receive' | 'warning';

const ICON_BUBBLE_TONE: Record<PromptIconTone, string> = {
  accent: 'bg-accent-primary/15 text-accent-primary',
  solid: 'bg-accent-primary text-pure-white',
  positive: 'bg-status-positive/15 text-status-positive',
  negative: 'bg-status-negative/15 text-negative-ink',
  // On the Receive tint a tint bubble would vanish, so it is the solid Receive colour with its
  // on-colour glyph: the one solid bubble, for money waiting.
  receive: 'bg-accent-receive text-accent-receive-on',
  // The warning card's bubble: the sand tint's own ink as a solid disc, the glyph in the page colour
  // (white on light, near-black on dark), so it reads on the sand tint in both themes.
  warning: 'bg-pending-tint-ink text-page'
};

interface PromptCardVariantStyle {
  /**
   * Set on Card itself, not the child: the Slot only joins the two class lists, so the outline's
   * `bg-page` would win over a tint set on the child.
   */
  card: string | undefined;
  bubbleTone: PromptIconTone;
  bubbleSize: 36 | 44;
  glyph: string | undefined;
  title: string | undefined;
  body: string;
  dismiss: string;
  chevron: string;
}

const DEFAULT_VARIANT_STYLE: PromptCardVariantStyle = {
  card: undefined,
  bubbleTone: 'accent',
  bubbleSize: 36,
  glyph: undefined,
  title: undefined,
  body: 'text-muted',
  dismiss: 'text-muted',
  chevron: 'dark:stroke-pure-white'
};

/** Every look a variant chooses, keyed by every variant so a new one cannot borrow another's. */
export const PROMPT_CARD_VARIANT_STYLE: Record<PromptCardVariant, PromptCardVariantStyle> = {
  default: DEFAULT_VARIANT_STYLE,
  // No look of its own: the default card.
  critical: DEFAULT_VARIANT_STYLE,
  receive: {
    card: 'border-transparent bg-accent-receive-tint',
    bubbleTone: 'receive',
    bubbleSize: 44,
    // A 14px glyph in the 44px bubble, as small inside it as the 36px one's.
    glyph: '!h-3.5 !w-3.5',
    title: 'font-extrabold',
    // In Nunito semibold: `face-heading` points the caption's own face there.
    body: 'face-heading font-semibold text-accent-receive-ink',
    dismiss: 'text-muted',
    // The chevron's stroke is set on its path, so the colour has to reach the path.
    chevron: '[&_path]:stroke-accent-receive-ink'
  },
  warning: {
    card: 'border-transparent bg-pending-tint',
    bubbleTone: 'warning',
    bubbleSize: 44,
    glyph: '!h-[18px] !w-[18px]',
    title: 'font-extrabold',
    body: 'face-heading font-semibold text-pending-tint-ink',
    dismiss: 'text-pending-tint-ink',
    chevron: 'dark:stroke-pure-white'
  }
};

interface PromptIconBubbleProps {
  tone: PromptIconTone;
  /** 24px for a status mark in the corner, 36px for the icon beside a title, 44px on a `receive` or `warning` card. */
  size: 24 | 36 | 44;
  role?: 'status';
  'aria-label'?: string;
  className?: string;
  children: React.ReactNode;
}

/**
 * The card's icon circle, in one shape: a round bubble in the tone's own tint carrying the tone's
 * own ink, like every other icon circle in the wallet. All four of the card's icons — its leading
 * glyph, the success and failure status marks and the hero lockup — are drawn by this, so none of
 * them can drift back into a squared tile on a solid fill with a white glyph.
 *
 * Deliberately not `Avatar`: that is a disc of one solid colour with WHITE initials or a white
 * glyph (`text-pure-white` sits in its base class and its `color` prop takes a raw CSS colour, not
 * a token), which is the opposite pairing to the tinted fill and tinted ink these bubbles use.
 */
const PromptIconBubble: FC<PromptIconBubbleProps> = ({
  tone,
  size,
  role,
  'aria-label': ariaLabel,
  className,
  children
}) => (
  <span
    role={role}
    aria-label={ariaLabel}
    className={classNames(
      'flex shrink-0 items-center justify-center overflow-hidden rounded-full',
      size === 24 ? 'h-6 w-6' : size === 44 ? 'h-11 w-11' : 'h-9 w-9',
      ICON_BUBBLE_TONE[tone],
      className
    )}
  >
    {children}
  </span>
);

export const PromptCard: FC<PromptCardProps> = ({
  title,
  body,
  bodyValue,
  icon,
  solidIcon = false,
  surface = 'outline',
  variant = 'default',
  hero,
  onClick,
  actionLabel,
  onAction,
  actionDisabled = false,
  status = 'idle',
  errorId,
  errorDiagnostics,
  onDismiss,
  className,
  'data-testid': testId,
  actionTestId
}) => {
  useUserVisibleError(status === 'failure' ? errorId : null, 'prompt', undefined, errorDiagnostics);
  const { t } = useTranslation();
  const dismissSlide = usePromptSlideDismiss();
  const look = PROMPT_CARD_VARIANT_STYLE[variant];

  const containerRef = useRef<HTMLDivElement>(null);
  // Whether the container itself (not a child) holds focus. It stays focusable while it
  // does: Chromium blurs a focused element the moment its tabindex is removed, which would
  // drop focus to the page before the hero-end hand-back below could move it on.
  const [holdsFocus, setHoldsFocus] = useState(false);

  const handleClick = () => {
    if (!onClick) return;
    // Only focus the user actually had in the card: a pointer tap that focused nothing
    // (Safari does not focus buttons on click) is not moved anywhere.
    const hadFocus = !!containerRef.current?.contains(document.activeElement);
    hapticLight();
    // Rendered and committed before this returns, so the check below sees what the tap did.
    flushSync(onClick);
    // A hero replaced the lockup and unmounted the button just pressed: keep focus in the
    // card instead of letting it fall to the page (#923).
    if (hadFocus && (!document.activeElement || document.activeElement === document.body)) {
      containerRef.current?.focus({ preventScroll: true });
    }
  };

  const handleDismiss = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (!onDismiss) return;
    hapticLight();
    if (dismissSlide) dismissSlide(onDismiss);
    else onDismiss();
  };

  const handleAction = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (!onAction || actionDisabled || status === 'loading' || status === 'success') return;
    hapticLight();
    onAction();
  };

  // The card action is a REAL button around the title lockup, not a
  // `role="button"` on the container: ARIA gives the button role presentational
  // children, which hid the dismiss X and CTA nested inside it. Its click
  // bubbles to the container handler, so a pointer tap anywhere on the card and
  // Enter/Space on this button both run the same action.
  const Lockup = onClick ? CardActionButton : 'div';

  // Every exit from the hero has to be narrated through the region that existed
  // BEFORE the change, not only hero-to-hero swaps: a failure drops the hero and
  // shows the faucet's message as plain body text beside a freshly mounted
  // failure indicator - which is exactly the node assistive tech does not
  // announce - so the message is carried here instead.
  const liveAnnouncement = hero
    ? [hero.label, hero.subLabel].filter(Boolean).join('. ')
    : status === 'failure'
      ? [t('failed'), body, bodyValue].filter(Boolean).join('. ')
      : '';

  const heroShown = hero !== undefined;
  // When a hero ends with focus still on the card, hand it to the card's own action
  // before paint; the blur that follows lets the container stop being focusable.
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!heroShown && container && document.activeElement === container) {
      container.querySelector<HTMLElement>('[data-card-action]')?.focus({ preventScroll: true });
    }
  }, [heroShown]);

  const reduceMotion = useReducedMotion();
  // A looping flip is exactly what reduced motion asks us not to run.
  const flipping = status === 'loading' && !reduceMotion;

  const ActionButton =
    actionLabel && onAction && status !== 'loading' && status !== 'success' ? (
      <button
        data-testid={actionTestId}
        type="button"
        onClick={handleAction}
        disabled={actionDisabled}
        className="shrink-0 rounded-full bg-accent-primary px-3 py-1.5 text-badge font-semibold text-pure-white disabled:cursor-not-allowed disabled:opacity-50"
      >
        {actionLabel}
      </button>
    ) : null;

  const StatusIndicator =
    status === 'loading' ? (
      <span role="status" aria-label={t('promptCardLoading')} className="shrink-0 text-accent-primary">
        <Icon name={IconName.Loader} size="sm" className="animate-spin" fill="currentColor" />
      </span>
    ) : status === 'success' ? (
      <PromptIconBubble tone="positive" size={24} role="status" aria-label={t('success')}>
        <Icon name={IconName.Checkmark} size="xs" className="scale-75" fill="currentColor" />
      </PromptIconBubble>
    ) : status === 'failure' ? (
      <PromptIconBubble tone="negative" size={24} role="status" aria-label={t('failed')}>
        <Icon name={IconName.Close} size="xs" fill="currentColor" />
      </PromptIconBubble>
    ) : null;

  return (
    // `outline`, like Activity's rows: a single actionable card that has to separate itself where it
    // sits on the page, not a grey block on the home page.
    <Card asChild surface={surface} padding="none" className={look.card}>
      <div
        ref={containerRef}
        data-testid={testId}
        // Focusable while a hero holds the card, as the place focus stays, and until focus leaves.
        tabIndex={heroShown || holdsFocus ? -1 : undefined}
        data-focus-fallback
        onFocus={event => {
          if (event.target === event.currentTarget) setHoldsFocus(true);
        }}
        onBlur={event => {
          // A page, tab or side-panel blur fires this too while focus stays on the card.
          if (event.target === event.currentTarget && document.activeElement !== event.currentTarget) {
            setHoldsFocus(false);
          }
        }}
        onClick={onClick ? handleClick : undefined}
        className={classNames(
          'relative overflow-hidden w-full h-[72px]',
          'flex items-center gap-3 px-4',
          // Tappable cards press in like the app's buttons do.
          onClick &&
            (reduceMotion
              ? 'transition-[box-shadow,background-color] duration-150 ease-hover'
              : 'transition-[scale,box-shadow,background-color] duration-150 ease-hover active:scale-[0.98]'),
          className
        )}
      >
        {!hero && icon && (
          <PromptIconBubble
            tone={solidIcon ? 'solid' : look.bubbleTone}
            size={look.bubbleSize}
            className={status === 'loading' ? 'animate-pulse' : undefined}
          >
            <Icon name={icon} size="sm" fill="currentColor" className={look.glyph} />
          </PromptIconBubble>
        )}
        {/* The hero replaces the title, body and CTA outright, so this is the only
          thing left to narrate the funding lifecycle. It is rendered on every
          card and never keyed: a live region is only announced when it already
          exists before its content changes, and the hero lockup itself is keyed
          by label, so putting the role there recreated the node on each swap
          and the "Funds deposited" beat went unannounced. */}
        <span role="status" aria-live="polite" className="sr-only">
          {liveAnnouncement}
        </span>
        {status === 'loading' && (
          <span aria-hidden="true" className="absolute inset-x-0 bottom-0 h-0.5 bg-accent-primary/15">
            <motion.span
              className="block h-full w-1/3 rounded-full bg-accent-primary"
              animate={reduceMotion ? { x: 0 } : { x: ['-100%', '300%'] }}
              transition={reduceMotion ? { duration: 0 } : { duration: 1.4, ease: 'easeInOut', repeat: Infinity }}
            />
          </span>
        )}
        {hero ? (
          // Keyed so the lockup re-pops when the hero swaps (Funding → Funded!).
          <motion.div
            key={hero.label}
            // The stable live region below narrates this; the keyed lockup is
            // recreated on every hero swap, so it must not be read a second time.
            aria-hidden="true"
            className="flex flex-1 flex-col items-center justify-center gap-1"
            initial={reduceMotion ? false : { opacity: 0, scale: 0.92 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={reduceMotion ? { duration: 0 } : { duration: 0.24, ease: [0.23, 1, 0.32, 1] }}
          >
            <div className="flex items-center gap-2.5">
              {/* The same bubble the card's other icons wear, sized to sit with its `text-title-page`
                  label - not a squared tile on a solid fill with a white glyph. */}
              <PromptIconBubble tone={hero.tone} size={36}>
                <motion.span
                  className="flex items-center justify-center"
                  animate={flipping ? { rotate: [0, 0, 180, 180, 360] } : { rotate: 0 }}
                  transition={
                    flipping
                      ? { duration: 2.2, times: [0, 0.35, 0.5, 0.85, 1], ease: [0.77, 0, 0.175, 1], repeat: Infinity }
                      : { duration: 0 }
                  }
                >
                  <Icon name={hero.icon} size="sm" fill="currentColor" />
                </motion.span>
              </PromptIconBubble>
              <span className="text-title-page text-ink">{hero.label}</span>
            </div>
            {hero.subLabel && <span className="text-caption text-muted">{hero.subLabel}</span>}
          </motion.div>
        ) : (
          <Lockup className="flex flex-col gap-0.5 min-w-0 flex-1 text-left text-ink">
            <div className={classNames('text-row-title truncate', look.title)}>{title}</div>
            {(body || bodyValue) && (
              <div className="flex min-w-0 items-baseline gap-1.5">
                {body && <span className={classNames('line-clamp-2 min-w-0 text-caption', look.body)}>{body}</span>}
                {bodyValue && <span className="shrink-0 text-value text-ink">{bodyValue}</span>}
              </div>
            )}
          </Lockup>
        )}
        {onDismiss && !hero ? (
          // Right rail: a plain dismiss X tucked in the box's top-right corner,
          // with the CTA/status on the body line below — same edge, no overlap.
          // Hidden during a hero takeover: an in-process card can't be dismissed.
          <div className="flex shrink-0 flex-col items-end justify-between self-stretch py-2">
            <button
              type="button"
              onClick={handleDismiss}
              aria-label={t('promptCardDismiss')}
              className={classNames('flex h-5 w-5 items-center justify-center', look.dismiss)}
            >
              <Icon name={IconName.Close} className="w-3.5 h-3.5" fill="currentColor" />
            </button>
            <div className="flex items-center gap-2">
              {StatusIndicator}
              {ActionButton}
            </div>
          </div>
        ) : (
          !hero && (
            <>
              {StatusIndicator}
              {ActionButton}
              <Icon name={IconName.ChevronRight} size="xs" className={look.chevron} />
            </>
          )
        )}
      </div>
    </Card>
  );
};

export default PromptCard;
