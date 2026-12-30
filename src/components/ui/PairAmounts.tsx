import React, { FC, useLayoutEffect, useRef } from 'react';

import { Icon, IconName } from 'app/icons/v2';

/** The smallest a pair is set, as a part of its own text size. A pair that needs less breaks before the arrow. */
const MIN_SCALE = 0.6;

interface PairAmountsProps {
  from: string;
  to?: string;
  /**
   * Marks what arrives, or the one amount there is: the amount the Activity row shows, so it travels into the page
   * (`components/flow/carry`).
   */
  carryValue?: string;
}

/**
 * Both sides of a swap or a bridge as one headline, "50 IMIDEN → 0.0215 IETH", in the text style of its parent. The
 * pair stays on one line: one too long for the width is set smaller, so a receipt and its Activity page, which have
 * the same width, draw it the same.
 */
export const PairAmounts: FC<PairAmountsProps> = ({ from, to, carryValue }) => {
  const boxRef = useRef<HTMLSpanElement>(null);
  const lineRef = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const box = boxRef.current;
    const line = lineRef.current;
    if (!box || !line) return undefined;
    const fit = () => {
      let scale = 1;
      line.style.flexWrap = '';
      line.style.maxWidth = '';
      line.style.fontSize = '';
      line.style.whiteSpace = '';
      line.style.overflowWrap = '';
      line.style.textAlign = '';
      // The arrow and its gaps keep their size, so it takes a few steps to fit the line inside them.
      for (let step = 0; step < 6 && box.clientWidth > 0 && line.offsetWidth > box.clientWidth; step++) {
        scale = Math.max(MIN_SCALE, (scale * (box.clientWidth - 1)) / line.offsetWidth);
        line.style.fontSize = `${scale}em`;
      }
      if (box.clientWidth > 0 && line.offsetWidth > box.clientWidth) {
        line.style.flexWrap = 'wrap';
        line.style.maxWidth = '100%';
        line.style.whiteSpace = 'normal';
        line.style.overflowWrap = 'anywhere';
        line.style.textAlign = 'center';
      }
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return undefined;
    // The line too: its width changes when the brand face loads.
    const observer = new ResizeObserver(fit);
    observer.observe(box);
    observer.observe(line);
    return () => observer.disconnect();
  }, [from, to]);

  return (
    <span className="block w-full px-5">
      <span ref={boxRef} className="flex w-full justify-center">
        <span ref={lineRef} className="flex shrink-0 items-center justify-center gap-x-2 whitespace-nowrap">
          <span
            data-carry={to === undefined ? carryValue && 'transaction-amount' : undefined}
            data-carry-value={to === undefined ? carryValue : undefined}
          >
            {from}
          </span>
          {to !== undefined && (
            <span className="flex items-center gap-2">
              <Icon
                name={IconName.ArrowRight}
                size="sm"
                fill="currentColor"
                className="shrink-0 text-muted"
                aria-hidden
              />
              <span data-carry={carryValue && 'transaction-amount'} data-carry-value={carryValue}>
                {to}
              </span>
            </span>
          )}
        </span>
      </span>
    </span>
  );
};
