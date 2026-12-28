import React, { FC, ReactNode, useLayoutEffect, useRef, useState } from 'react';

import classNames from 'clsx';
import { motion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { ReactComponent as BreadLogo } from 'app/icons/brand/new-bread.svg';
import { Icon, IconName } from 'app/icons/v2';
import { usePreset } from 'lib/animation';
import { hapticLight } from 'lib/mobile/haptics';
import { useCardColor } from 'lib/settings/card-color';
import { useCardDesign } from 'lib/settings/card-design';
import { CardColor, CardDesign } from 'lib/settings/constants';
import { usePrimaryPress } from 'lib/ui/usePrimaryPress';

import { CopyButton } from './CopyButton';
import { Pill } from './Pill';
import { Skeleton } from './Skeleton';

export type BalanceDeltaDirection = 'positive' | 'negative' | 'neutral';

/* Card background per picked color — the card-* tokens resolve light/dark
 * variants via CSS vars, so no dark: classes needed. Shared with the
 * AccountsDrawer swatches. */
export const CARD_COLOR_BG: Record<CardColor, string> = {
  slate: 'bg-card-slate',
  orange: 'bg-card-orange',
  blue: 'bg-card-blue',
  green: 'bg-card-green',
  purple: 'bg-card-purple'
};

/* The card is two-tone: the colour is solid in light mode, 50% over the page in dark mode, and the
 * footer sits on a darker well of it. The five colors are brand colors and never shift for contrast. */
export const CARD_COLOR_SURFACE: Record<CardColor, string> = {
  slate: 'bg-card-slate dark:bg-card-slate/50',
  orange: 'bg-card-orange dark:bg-card-orange/50',
  blue: 'bg-card-blue dark:bg-card-blue/50',
  green: 'bg-card-green dark:bg-card-green/50',
  purple: 'bg-card-purple dark:bg-card-purple/50'
};

const LAYER = 'pointer-events-none absolute inset-0';

/**
 * The card's finish, drawn over its colour and under its light and content. Every finish is white at
 * low strength on the card's own colour, so it suits every card colour and both themes. Shared with
 * the AccountsDrawer's design tiles, which draw it at their own size.
 */
export const CardDesignLayers: FC<{ design: CardDesign }> = ({ design }) => {
  switch (design) {
    case 'etched':
      return (
        <>
          <div
            aria-hidden="true"
            className={classNames(
              LAYER,
              'bg-balance-etch [mask-image:var(--mask-balance-etch)] [-webkit-mask-image:var(--mask-balance-etch)]'
            )}
          />
          <div aria-hidden="true" className={classNames(LAYER, 'bg-balance-sheen')} />
        </>
      );
    case 'brushed':
      return (
        <>
          <div aria-hidden="true" className={classNames(LAYER, 'bg-balance-brushed bg-cover opacity-20')} />
          <div aria-hidden="true" className={classNames(LAYER, 'bg-balance-sheen')} />
        </>
      );
    case 'frosted':
      return (
        <>
          <div aria-hidden="true" className={classNames(LAYER, 'bg-balance-frost')} />
          <div aria-hidden="true" className={classNames(LAYER, 'bg-balance-grain bg-cover opacity-12')} />
        </>
      );
    case 'logo':
      return (
        <div aria-hidden="true" className={classNames(LAYER, 'overflow-hidden')}>
          <BreadLogo
            className={classNames(
              'absolute -top-[22%] left-[48%] h-[150%] w-auto opacity-22',
              '[&_path]:fill-transparent [&_path]:stroke-pure-white [&_path]:[stroke-width:1.1px] [&_path]:[vector-effect:non-scaling-stroke]'
            )}
          />
        </div>
      );
    default:
      return null;
  }
};

const LEADING_SIGN = /^[+\-\u2212]\s*/;

/**
 * Which way the change pill points. A percentage that rounds to zero is neutral when the absolute
 * is absent or also rounds to zero, whatever direction the caller supplies, so the card never
 * shows an arrow for no movement. A nonzero absolute uses its leading minus as negative and any
 * other mark as positive. A nonzero percentage follows the supplied direction, then its own sign.
 */
export function resolveDeltaDirection(delta: {
  percentage: string;
  absolute?: string;
  direction?: BalanceDeltaDirection;
}): BalanceDeltaDirection {
  const magnitude = Number.parseFloat(delta.percentage.replace(/[^\d.]/g, ''));
  if (!Number.isFinite(magnitude) || magnitude === 0) {
    if (delta.absolute === undefined) return 'neutral';
    const absoluteMagnitude = Number.parseFloat(delta.absolute.replace(/[^\d.]/g, ''));
    if (!Number.isFinite(absoluteMagnitude) || absoluteMagnitude === 0) return 'neutral';
    return /^\s*[-\u2212]/.test(delta.absolute) ? 'negative' : 'positive';
  }
  if (delta.direction) return delta.direction;
  return /^\s*[-\u2212]/.test(delta.percentage) ? 'negative' : 'positive';
}

export interface BalanceCardProps {
  /** Truncated display label, e.g. `mtst1aqg...940z`. */
  accountNumber: string;
  /** Full account id used when copying to clipboard. Falls back to accountNumber. */
  accountId?: string;
  /** The account's name, shown in the footer beside its address. */
  accountName?: string;
  /**
   * An alias of the account, such as its Miden Name. When set, the address label shows it before
   * the address. The copy text does not change.
   */
  accountAlias?: string;
  amount: ReactNode;
  currency?: string;
  delta?: {
    absolute: string;
    percentage: string;
    direction?: BalanceDeltaDirection;
  };
  onMore?: () => void;
  balanceAction?: ReactNode;
  state?: 'default' | 'loading' | 'zero';
  className?: string;
}

/* The card is the widest tappable surface on the page, so it dips less than the keys' 0.96. */
const CARD_PRESS_SCALE = 0.98;

const AMOUNT_MAX_REM = 3.5;
const AMOUNT_MIN_REM = 2.5;

/* Shrinks the balance font so the full amount always fits the card width.
 * Text width scales linearly with font size, so one measurement yields the
 * exact fit — no iterate-until-fit loop. Sized in rem so it tracks the root
 * font size. Falls back to maxRem when layout isn't available (jsdom). */
function useFitFontSize(maxRem: number, minRem: number, active: boolean) {
  const rowRef = useRef<HTMLDivElement | null>(null);
  const textRef = useRef<HTMLSpanElement | null>(null);
  const [fontSizeRem, setFontSizeRem] = useState(maxRem);

  useLayoutEffect(() => {
    const row = rowRef.current;
    const text = textRef.current;
    if (!active || !row || !text) return;

    const fit = () => {
      const textWidth = text.scrollWidth;
      const currentPx = parseFloat(getComputedStyle(text).fontSize);
      if (textWidth === 0 || !currentPx) return;
      const rootPx = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      const suffix = text.nextElementSibling;
      const gapPx = parseFloat(getComputedStyle(text.parentElement ?? row).columnGap) || 0;
      const suffixWidth = suffix instanceof HTMLElement ? suffix.offsetWidth + gapPx : 0;
      const available = row.clientWidth - suffixWidth;
      if (available <= 0) return;
      const widthAtMaxPx = (textWidth / currentPx) * maxRem * rootPx;
      const next = Math.min(maxRem, Math.max(minRem, (maxRem * available) / widthAtMaxPx));
      setFontSizeRem(Math.round(next * 1000) / 1000);
    };

    fit();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(fit);
    observer.observe(row);
    observer.observe(text);
    return () => observer.disconnect();
  }, [maxRem, minRem, active]);

  return { rowRef, textRef, fontSizeRem };
}

export const BalanceCard: FC<BalanceCardProps> = ({
  accountNumber,
  accountId,
  accountName,
  accountAlias,
  amount,
  currency = 'USD',
  delta,
  onMore,
  balanceAction,
  state = 'default',
  className
}) => {
  const { t } = useTranslation();
  const isLoading = state === 'loading';
  const isZero = state === 'zero';
  const cardColor = useCardColor();
  const cardDesign = useCardDesign();
  const { rowRef, textRef, fontSizeRem } = useFitFontSize(AMOUNT_MAX_REM, AMOUNT_MIN_REM, !isLoading);
  const press = usePreset('press');
  // The card dips like the passcode keys, but only for a press on its own options button: the copy
  // control is a sibling, so a whileTap on the card would dip it for a copy too. Only the primary
  // pointer counts. Reduced motion keeps the dip, made instant by the preset's transition.
  const { pressed, handlers: pressHandlers } = usePrimaryPress();

  const deltaDirection = delta ? resolveDeltaDirection(delta) : 'neutral';
  // A neutral change carries no sign: the arrow and the sign are how the pill shows direction.
  // When the percentage rounds to zero, a nonzero absolute keeps its sign on both pill strings.
  const deltaText = (value: string) => (deltaDirection === 'neutral' ? value.replace(LEADING_SIGN, '') : value);

  const handleMoreClick = () => {
    if (!onMore) return;
    hapticLight();
    onMore();
  };
  return (
    <motion.div
      data-pressed={pressed || undefined}
      aria-busy={isLoading || undefined}
      animate={{ scale: pressed ? CARD_PRESS_SCALE : 1 }}
      transition={press.transition}
      className={classNames(
        'relative w-full overflow-hidden text-surface-balance-fg rounded-lg-token shadow-balance',
        CARD_COLOR_SURFACE[cardColor],
        onMore && 'cursor-pointer',
        className
      )}
    >
      {/* The whole card opens the account options, but as a real button UNDER the content, never
          around it: a role=button container makes its children presentational, so the balance and
          the copy control stopped being reachable for assistive tech. The content above it is
          transparent to taps, so a tap anywhere still opens the options, while the copy button
          keeps its own. */}
      {/* The card's light, over its color and under everything else; taps pass through it. */}
      <CardDesignLayers design={cardDesign} />
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 bg-balance-glow" />
      {onMore && (
        <button
          type="button"
          onClick={handleMoreClick}
          {...pressHandlers}
          aria-label={t('balanceCardAccountOptions')}
          // The ring has to be inset: this button's border box is exactly the box the card clips
          // to, so an outside ring is clipped away and keyboard focus would show nothing at all.
          className="absolute inset-0 z-0 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-primary focus-visible:outline-none"
        />
      )}
      <div className={classNames('relative px-5 pt-6 pb-5', onMore && 'pointer-events-none')}>
        {/* Every text on the card is the full-strength card ink: hierarchy comes from size and
            weight, since any translucent ink falls under 4.5:1 on the lighter card colors. */}
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <div data-testid="balance-card-label" className="min-w-0 text-value">
            {t('balanceCardTotalBalance')}
          </div>
          {balanceAction && (
            <div
              data-testid="balance-card-action"
              className="pointer-events-auto ms-auto min-w-0 max-w-full empty:hidden"
            >
              {balanceAction}
            </div>
          )}
        </div>

        <div ref={rowRef} className="mt-2 flex items-end leading-none min-w-0">
          {isLoading ? (
            <Skeleton tone="inverse" className="h-12 w-48" />
          ) : (
            <div className="flex items-baseline gap-1.5 min-w-0">
              <span
                ref={textRef}
                style={{ fontSize: `${fontSizeRem}rem` }}
                className="text-display leading-none whitespace-nowrap"
              >
                {/* eslint-disable-next-line i18next/no-literal-string -- pre-formatted zero value, not translatable copy */}
                {isZero ? '0.00' : amount}
              </span>
              {/* The entry pattern's unit: 22px beside the amount, on its baseline. */}
              <span data-testid="balance-card-currency" className="shrink-0 text-entry-unit leading-none">
                {currency}
              </span>
            </div>
          )}
        </div>

        {/* 2px plus the ~10px the 56px amount's line box keeps under its digits: a 12px visible gap. */}
        {delta && !isLoading && (
          <div className="mt-0.5 flex">
            <Pill
              tone="inverse"
              size="sm"
              data-testid="balance-card-delta"
              icon={
                deltaDirection === 'neutral' ? undefined : (
                  // The `!` beats the default md size <Icon> injects; under Tailwind v4 it otherwise wins.
                  <Icon
                    name={deltaDirection === 'negative' ? IconName.ArrowDown : IconName.ArrowUp}
                    className="w-3.5! h-3.5!"
                  />
                )
              }
            >
              {t('balanceCardDeltaPill', {
                absolute: deltaText(delta.absolute),
                percentage: deltaText(delta.percentage)
              })}
            </Pill>
          </div>
        )}
      </div>

      {/* The footer is the card's second tone: a darker well of the same colour. */}
      <div
        data-testid="balance-card-footer"
        className={classNames(
          'relative flex min-h-11 items-center justify-between gap-3 bg-surface-balance-footer px-5',
          onMore && 'pointer-events-none'
        )}
      >
        {accountName && (
          <span data-testid="balance-card-account-name" className="min-w-0 truncate text-value">
            {accountName}
          </span>
        )}
        {/* The copy control takes its own taps back; it is a sibling of the options button, so a
            copy can no longer also open the options. */}
        <span className={classNames('pointer-events-auto flex min-w-0', accountName ? 'ml-auto' : '-ml-2')}>
          <CopyButton
            text={accountId ?? accountNumber}
            data-testid="balance-card-copy-address"
            aria-label={copied => (copied ? t('balanceCardAddressCopied') : t('balanceCardCopyAddress'))}
            label={
              accountAlias
                ? t('balanceCardAccountWithName', { name: accountAlias, number: accountNumber })
                : accountNumber
            }
            // The address stays put; the glyph alone morphs to the check.
            copiedLabel={null}
            icon="trailing"
            className="-mr-2 flex min-h-11 min-w-0 items-center px-2 text-surface-balance-fg active:opacity-80 transition-opacity"
            contentClassName="text-value leading-none"
          />
        </span>
      </div>
      {/* Over the footer, which would cover an inset shadow of the card itself. */}
      <div aria-hidden="true" className={classNames(LAYER, 'rounded-[inherit] shadow-balance-ledge')} />
    </motion.div>
  );
};

export default BalanceCard;
