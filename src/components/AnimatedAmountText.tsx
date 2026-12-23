import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';

import classNames from 'clsx';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';

import { durations, easings, resolveTransition, springs } from 'lib/animation';
import { getCurrentLocale } from 'lib/i18n/core';

/**
 * The thousands mark the app language writes, or null where it would read as the decimal point.
 * The amount field always takes "." as its decimal point, so a language that groups with "."
 * (German, Spanish, …) gets no grouping rather than "1.250" meaning one thousand.
 */
export function amountGroupSeparator(locale: string = getCurrentLocale()): string | null {
  try {
    const group = new Intl.NumberFormat(locale.replace('_', '-'))
      .formatToParts(1000)
      .find(part => part.type === 'group')?.value;
    return group && group !== '.' ? group : null;
  } catch {
    return null;
  }
}

export interface AmountGlyph {
  /** Stable identity across edits: a digit keeps its key while it stays in its slot. */
  key: string;
  char: string;
  /** Index of this character in the raw value; null for a thousands mark, which the value does not hold. */
  raw: number | null;
}

/**
 * Splits a raw amount ("1250.5") into the glyphs drawn for it ("1,250.5"). Integer digits are keyed by
 * their slot from the left, so typing at the end leaves the earlier digits in place; a thousands mark
 * is keyed by its group from the right, so it slides left as the number grows instead of popping.
 */
export function amountGlyphs(value: string, group: string | null): AmountGlyph[] {
  const glyphs: AmountGlyph[] = [];
  let raw = 0;
  const negative = value.startsWith('-');
  if (negative) glyphs.push({ key: 'sign', char: '-', raw: raw++ });
  const body = negative ? value.slice(1) : value;
  const point = body.indexOf('.');
  const integer = point === -1 ? body : body.slice(0, point);
  Array.from(integer).forEach((char, i) => {
    glyphs.push({ key: `i${i}${char}`, char, raw: raw++ });
    const fromRight = integer.length - 1 - i;
    if (group && fromRight > 0 && fromRight % 3 === 0)
      glyphs.push({ key: `g${fromRight / 3}`, char: group, raw: null });
  });
  if (point !== -1) {
    glyphs.push({ key: 'point', char: '.', raw: raw++ });
    const fraction = body.slice(point + 1);
    Array.from(fraction).forEach((char, j) => glyphs.push({ key: `f${j}${char}`, char, raw: raw++ }));
  }
  return glyphs;
}

/** The amount as drawn, thousands marks included: what sizes a centred field. */
export function groupedAmountText(value: string, group: string | null): string {
  return amountGlyphs(value, group)
    .map(glyph => glyph.char)
    .join('');
}

export interface AnimatedAmountTextProps {
  /** Names the figure for the next screen to pick up (`components/flow/carry.ts`). */
  carry?: string;
  value: string;
  group: string | null;
  /** The input's collapsed selection, as an index into the raw value; null draws no caret. */
  caret: number | null;
  /** A centred field: with no digits the caret stands on the placeholder's centre, where the platform's would. */
  centerEmptyCaret?: boolean;
  className?: string;
}

/**
 * The amount field's figure, drawn over the real input (whose own text and caret are hidden): a typed
 * digit rises in from below out of a blur, a deleted one drops away, and the digits and thousands marks
 * that stay slide to their new places. It draws the caret too, since the input's own caret sits at the
 * raw text's positions, which the thousands marks move. Decorative only (aria-hidden); the input stays
 * the control and keeps the exact value.
 */
export const AnimatedAmountText: React.FC<AnimatedAmountTextProps> = ({
  carry,
  value,
  group,
  caret,
  centerEmptyCaret = false,
  className
}) => {
  const reduce = useReducedMotion();
  const glyphs = useMemo(() => amountGlyphs(value, group), [value, group]);
  const enter = resolveTransition(reduce, springs.magnetic);
  const shift = resolveTransition(reduce, springs.standard);
  const leave = resolveTransition(reduce, { duration: durations.fast, ease: easings.easeInCubic });
  const nodes = useRef(new Map<string, HTMLSpanElement>());
  const root = useRef<HTMLSpanElement>(null);
  const [caretLeft, setCaretLeft] = useState<number | null>(null);

  useLayoutEffect(() => {
    if (caret === null) {
      setCaretLeft(null);
      return;
    }
    // offsetLeft is the settled layout position (a running slide is a transform), so the caret goes
    // straight to where the text is landing.
    const atGlyph = glyphs.find(glyph => glyph.raw === caret);
    const last = glyphs[glyphs.length - 1];
    if (atGlyph) {
      setCaretLeft(nodes.current.get(atGlyph.key)?.offsetLeft ?? 0);
    } else if (last) {
      const node = nodes.current.get(last.key);
      setCaretLeft(node ? node.offsetLeft + node.offsetWidth : 0);
    } else {
      setCaretLeft(centerEmptyCaret ? (root.current?.offsetWidth ?? 0) / 2 : 0);
    }
  }, [glyphs, caret, className, centerEmptyCaret]);

  return (
    <span
      ref={root}
      aria-hidden="true"
      data-carry={carry}
      data-carry-value={carry === 'amount' ? value : undefined}
      className={classNames('pointer-events-none relative whitespace-pre', className)}
    >
      <AnimatePresence initial={false} mode="popLayout">
        {glyphs.map(glyph => (
          <motion.span
            key={glyph.key}
            ref={node => {
              if (node) nodes.current.set(glyph.key, node);
              else nodes.current.delete(glyph.key);
            }}
            layout="position"
            className="inline-block origin-bottom"
            initial={{ opacity: 0, y: '0.45em', scale: glyph.raw === null ? 0.3 : 0.55, filter: 'blur(6px)' }}
            animate={{ opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
            exit={{ opacity: 0, y: '0.25em', scale: 0.5, filter: 'blur(4px)', transition: leave }}
            transition={{ ...enter, layout: shift }}
          >
            {glyph.char}
          </motion.span>
        ))}
      </AnimatePresence>
      {caretLeft !== null && (
        <motion.span
          key={`caret-${value}-${caret}`}
          className="absolute top-[0.08em] h-[0.84em] w-0.5 rounded-full bg-accent-primary"
          style={{ left: caretLeft }}
          // The platform caret's blink: solid for half the beat, gone for the other half; it restarts on each edit.
          animate={reduce ? undefined : { opacity: [1, 1, 0, 0] }}
          transition={
            reduce ? undefined : { duration: durations.caretBlink, times: [0, 0.5, 0.5, 1], repeat: Infinity }
          }
        />
      )}
    </span>
  );
};
