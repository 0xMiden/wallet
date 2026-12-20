import React, { FC, ReactNode } from 'react';

import { motion } from 'framer-motion';

import { springs, useMotion } from 'lib/animation';
import { cn } from 'lib/ui/util';

/** The smallest fill, in percent, that the bar draws for an amount above zero, so a small part stays visible. */
const MIN_VISIBLE_PERCENT = 0.1;

export interface AmountProgressProps {
  /** The part that is done, in percent. Undefined when it is not known: then no fill, no percentage, no value. */
  percentage?: number;
  /** True when the done amount is above zero. The bar then draws at least a small fill. */
  aboveZero: boolean;
  /** The line under the bar, for example "40 of 100 USDC filled". It also names the bar. */
  label: string;
  /** The percentage text to the right of the label, and the value text of the bar. Undefined when not known. */
  percentageText?: string;
  /** The id of the label. The section and the bar point to it. */
  labelId: string;
  /** The colour class of the fill, a `bg-tx-*` token. */
  fillClassName: string;
  fillTestId?: string;
  labelTestId?: string;
  /** Layout only (margins). */
  className?: string;
  /** Content under the label line, inside the same section (for example a status badge). */
  children?: ReactNode;
}

/**
 * An amount that is done out of a total, as a bar with a label and a percentage under it. The swap receipt shows
 * the filled part of an order with it, and a NEAR Intents deposit shows the deposited part. An unknown amount is
 * not zero: it draws no fill, no percentage and no `aria-valuenow`, which is the ARIA indeterminate state.
 */
export const AmountProgress: FC<AmountProgressProps> = ({
  percentage,
  aboveZero,
  label,
  percentageText,
  labelId,
  fillClassName,
  fillTestId,
  labelTestId,
  className,
  children
}) => {
  const transition = useMotion(springs.standard);
  return (
    <section className={className} aria-labelledby={labelId}>
      <div
        className="h-3.5 overflow-hidden rounded-full bg-surface-inactive"
        role="progressbar"
        aria-labelledby={labelId}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percentage}
        aria-valuetext={percentageText}
      >
        {percentage !== undefined && (
          <motion.div
            data-testid={fillTestId}
            className={cn('h-full origin-left rounded-full', fillClassName)}
            initial={{ scaleX: 0 }}
            animate={{ scaleX: Math.max(percentage, aboveZero ? MIN_VISIBLE_PERCENT : 0) / 100 }}
            transition={transition}
          />
        )}
      </div>

      <div className="mt-2 flex items-start justify-between gap-4 font-heading">
        <span id={labelId} data-testid={labelTestId} className="text-sm font-semibold text-text-primary-token">
          {label}
        </span>
        {percentage !== undefined && (
          <span className="shrink-0 text-sm font-semibold text-text-secondary-token">{percentageText}</span>
        )}
      </div>

      {children}
    </section>
  );
};
