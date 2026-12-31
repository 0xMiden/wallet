import React, { FC, ReactNode } from 'react';

import classNames from 'clsx';
import { motion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { useSettleLayoutTransition } from 'app/layouts/page-active';
import { hapticLight } from 'lib/mobile/haptics';
import { cn } from 'lib/ui/util';

import { FOCUSABLE_CLASSES } from './Card';
import { Status, StatusBadge } from './StatusBadge';
import { TokenAmount } from './TokenAmount';

/** Extra batch-claim assets rendered inline before the row collapses to a count. */
const EXTRA_ASSET_PREVIEW_COUNT = 2;

export type ActivityAmountDirection = 'positive' | 'negative' | 'neutral';

export interface ActivityRowProps {
  /** Glyph rendered inside the colored square. Pass a white-stroked SVG; it is forced to 16x16. */
  icon: ReactNode;
  /**
   * Tailwind classes for the icon square's background. Defaults to a neutral
   * gray; callers should pass the appropriate accent (e.g. `bg-receive-green`).
   */
  iconBg?: string;
  title: string;
  subtitle?: string;
  amount?: {
    value: string;
    /** Token symbol, rendered in the neutral heading color next to the value. */
    symbol?: string;
    direction?: ActivityAmountDirection;
    /**
     * The value is already a display string from `formatMoneyAmount`, so it is shown as given
     * instead of re-rounded to three decimals (which would turn an Earn withdrawal's 0.0012 into 0.001).
     */
    preformatted?: boolean;
    /**
     * Further assets appended inline after the first, comma-separated and in the
     * same colour — a batch claim of several tokens reads "+20 A, +10 B". Each
     * `value` carries its own sign like the primary `value`. `key` must be stable
     * and unique (the source faucet id): two faucets can format to the same
     * amount and to the same symbol, since an unresolvable one reads "Unknown".
     *
     * Only the first `EXTRA_ASSET_PREVIEW_COUNT` render; the remainder collapse
     * to a "+N more" count, so pass these in the order worth showing — they are
     * rendered in the given order, not sorted. The detail view's summary pill
     * wraps and lists every asset.
     */
    extra?: { key: string; value: string; symbol?: string }[];
  };
  /** The row's status, drawn as a `sm` `StatusBadge` under the amount. */
  status?: Status;
  /**
   * `card` (default): a row that is a card of its own. `list`: a row of one shared card (a token page's
   * recent activity), with a larger icon, money out in plain `ink`, and the status beside the date.
   */
  appearance?: 'card' | 'list';
  /** Right-aligned time or date under the amount. With a `status` in a `list` row the two share the line. */
  timestamp?: string;
  /**
   * A mark the row positions in its own left margin rather than in the content flow — an
   * `UnreadDot`. Absolutely placed on purpose: a dot that took layout would shift the leading
   * avatar and the title column between a read row and an unread one, and the column has to
   * start at the same x down the whole list.
   */
  leading?: ReactNode;
  /** Called with the row's own element, which a page that opens out of the row starts from. */
  onClick?: (row: HTMLElement) => void;
  /**
   * What the row shows, when its icon and amount travel into the page it opens (`data-carry`, components/flow/carry).
   */
  carryValue?: string;
  /**
   * Layout, or the surface a `Card asChild` draws onto the row. Merged with `cn`, so a card's
   * padding replaces the row's own `py-4` instead of fighting it.
   */
  className?: string;
  /**
   * Optional E2E hook. The component destructures its props (no rest spread), so
   * a `data-testid` cannot be threaded through from the call site — it has to be
   * an explicit prop. When set, the root carries it and the text parts carry
   * `${testId}-title` / `-subtitle` / `-amount` / `-status`, so a spec can assert
   * the row's amount and recipient exactly instead of substring-matching the row.
   */
  testId?: string;
  /**
   * Stable per-entry identifier, mirrored to `data-entry-key`. A spec cannot
   * address a row by its rendered address: that string is truncated, and on a
   * composite account id BOTH visible halves are shared network-wide
   * (`mtst1a…qq9wr6w`), so it matches every row rather than one.
   */
  entryKey?: string;
}

// The status badge's sage and clay inks, so an amount and the badge under it speak one palette.
// Never the raw status fills (#90BA89 was 2.19:1 on white): on the row's `fill` card these read
// 5.62 / 5.56:1 light and 8.38 / 7.30:1 dark (`lib/ui/design-tokens.test.ts`).
const AMOUNT_COLOR: Record<ActivityAmountDirection, string> = {
  positive: 'text-positive-tint-ink',
  negative: 'text-negative-tint-ink',
  neutral: 'text-ink'
};

const DISPLAY_DECIMAL_PLACES = 3;

export const ActivityRow: FC<ActivityRowProps> = ({
  icon,
  iconBg = 'bg-fill',
  title,
  subtitle,
  amount,
  status,
  appearance = 'card',
  timestamp,
  leading,
  onClick,
  carryValue,
  className,
  testId,
  entryKey
}) => {
  const { t } = useTranslation();
  const inList = appearance === 'list';
  const direction = amount?.direction ?? 'neutral';
  const amountColor = AMOUNT_COLOR[inList && direction === 'negative' ? 'neutral' : direction];
  // `settle` for the row's layout move: the most damped preset, so a slide
  // comes to rest with no overshoot. Under reduced motion `useMotion`
  // collapses it to an instant tween, so a filter change still swaps the
  // list, only without the movement.
  const transition = useSettleLayoutTransition();
  const handleClick = (event: React.MouseEvent<HTMLElement>) => {
    if (!onClick) return;
    hapticLight();
    onClick(event.currentTarget);
  };
  // A "Claim All" can sweep up any number of distinct assets, and this row has
  // one line for them; past a couple the amount column starves the title beside
  // it. Show the first few in the order the caller passed and count the rest.
  // The row opens the detail view, whose summary pill wraps and so does list
  // every asset in full.
  const extra = amount?.extra ?? [];
  const visibleExtra = extra.slice(0, EXTRA_ASSET_PREVIEW_COUNT);
  const extraOverflowCount = extra.length - visibleExtra.length;
  // The row is a Framer element so a list can animate it as a plain list item:
  // `layout="position"` slides the rows that stay into place when a filter or a
  // search removes a neighbour. Nothing fades: a removed row leaves at once and
  // a new one appears in place, the way a native list behaves. The tap state is
  // Framer's, so it shares the channel a layout move may hold.
  // Position-only is load-bearing, not a preference: a full `layout` also scales,
  // and Framer can only undo that scale for a radius it reads from `style` or a
  // motion value. The avatar and the status dot below are plain elements whose
  // radius is a class, so under a full `layout` both draw as ovals for the whole
  // spring. Same reason as the inline radius on SegmentedActionBar's pill and segments.
  // Every row is the same height: the title and subtitle each hold one line, so a long
  // subtitle (a guardian's two provider names) truncates instead of pushing the row taller.
  const rowClassName = cn(
    'relative w-full flex items-center py-4 justify-between gap-3',
    onClick && ['cursor-pointer text-left', FOCUSABLE_CLASSES],
    className
  );
  const content = (
    <>
      {leading}
      <div className={classNames('flex min-w-0 flex-1 items-center', inList ? 'gap-3.5' : 'gap-2')}>
        <div
          data-carry={carryValue && 'transaction-icon'}
          data-carry-value={carryValue}
          className={classNames(
            'shrink-0 flex items-center justify-center rounded-full text-pure-white',
            inList ? 'size-12 [&_svg]:size-5' : 'size-10 [&_svg]:size-4',
            iconBg
          )}
        >
          {icon}
        </div>

        <div className="flex min-w-0 flex-col text-ink dark:text-pure-white">
          <span data-testid={testId && `${testId}-title`} className="truncate text-row-title">
            {title}
          </span>
          {subtitle && (
            <span data-testid={testId && `${testId}-subtitle`} className="truncate text-caption-heading text-muted">
              {subtitle}
            </span>
          )}
        </div>
      </div>

      {/* Never shrinks and is capped at half the row, so a short amount or badge keeps its width and a long amount,
          token name or asset list truncates inside the cap instead of starving the title. The line takes `text-ink`
          for its ellipsis, which would otherwise draw in the button's default colour. */}
      <div className="flex shrink-0 max-w-1/2 flex-col items-end gap-1">
        {amount && (
          <span
            data-testid={testId && `${testId}-amount`}
            data-carry={carryValue && 'transaction-amount'}
            data-carry-value={carryValue}
            className="max-w-full truncate text-value text-right text-ink"
          >
            {amount.value !== '' && (
              <span className={amountColor} data-carry-tint={carryValue && ''}>
                {amount.preformatted ? (
                  amount.value
                ) : (
                  <TokenAmount
                    amount={amount.value}
                    minimumFractionDigits={DISPLAY_DECIMAL_PLACES}
                    rounding={amount.direction === 'negative' ? 'up' : 'down'}
                    preserveSign
                    className={amountColor}
                  />
                )}
              </span>
            )}
            {amount.symbol ? (
              <span className="text-ink">{amount.value === '' ? amount.symbol : ` ${amount.symbol}`}</span>
            ) : null}
            {/* Every further asset of a batch claim follows inline: "+20 A, +10 B".
                The test id is indexed so each asset stays individually addressable —
                a repeated one makes `getByTestId` ambiguous under strict mode.
                An asset whose scale never resolved carries an empty `value`; it is
                named without a number, and without the space that would otherwise
                sit between the missing number and the symbol. */}
            {visibleExtra.map((line, index) => (
              <span key={line.key} data-testid={testId && `${testId}-amount-extra-${index}`}>
                {/* eslint-disable-next-line i18next/no-literal-string -- list separator, not translatable copy */}
                <span className="text-ink">, </span>
                {line.value !== '' && (
                  <span className={amountColor}>
                    {
                      <TokenAmount
                        amount={line.value}
                        minimumFractionDigits={DISPLAY_DECIMAL_PLACES}
                        rounding={amount.direction === 'negative' ? 'up' : 'down'}
                        preserveSign
                        className={amountColor}
                      />
                    }
                  </span>
                )}
                {line.symbol ? (
                  <span className="text-ink">{line.value === '' ? line.symbol : ` ${line.symbol}`}</span>
                ) : null}
              </span>
            ))}
            {extraOverflowCount > 0 && (
              <span data-testid={testId && `${testId}-amount-extra-overflow`} className="text-ink">
                {/* eslint-disable-next-line i18next/no-literal-string -- list separator, not translatable copy */}
                <span>, </span>
                {t('andMoreAssets', { count: extraOverflowCount })}
              </span>
            )}
          </span>
        )}
        {(status || timestamp) && (
          <span
            className={classNames('flex justify-end gap-1', inList ? 'flex-wrap items-center' : 'flex-col items-end')}
          >
            {status && <StatusBadge status={status} data-testid={testId && `${testId}-status`} />}
            {timestamp && (
              <span
                data-testid={testId && `${testId}-time`}
                className={classNames('text-muted', inList ? 'text-caption-heading' : 'text-caption')}
              >
                {timestamp}
              </span>
            )}
          </span>
        )}
      </div>
    </>
  );
  // A row that opens something is a native button, as CardButton is, so focus, Enter and Space are the
  // element's own.
  if (onClick) {
    return (
      <motion.button
        type="button"
        layout="position"
        whileTap={{ opacity: 0.9 }}
        transition={transition}
        data-testid={testId}
        data-entry-key={entryKey}
        onClick={handleClick}
        className={rowClassName}
      >
        {content}
      </motion.button>
    );
  }
  return (
    <motion.div
      layout="position"
      transition={transition}
      data-testid={testId}
      data-entry-key={entryKey}
      className={rowClassName}
    >
      {content}
    </motion.div>
  );
};

export default ActivityRow;
