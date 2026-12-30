import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

import {
  animate,
  AnimatePresence,
  motion,
  MotionConfig,
  useIsPresent,
  useMotionValue,
  useReducedMotion
} from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { TokenLogo } from 'components/TokenLogo';
import { durations, easings, resolveTransition, springs } from 'lib/animation';
import { hapticLight, hapticSelection } from 'lib/mobile/haptics';
import { useMobileBackHandler } from 'lib/mobile/useMobileBackHandler';
import { cn } from 'lib/ui/util';

import { DepositAmount } from './parts';
import * as s from './styles';
import type { DepositAmountValue, DepositTokenDisplay } from './types';

/** One route the deposit can take. */
export interface DepositRouteOption {
  id: string;
  /** The route's name (Agglayer, Epoch). */
  name: string;
  /** The arrival time, already translated ("About 2 minutes"). */
  arrivesIn: string;
  /** What arrives with this route. Omit while it is not known. */
  received?: DepositAmountValue;
  /** The route's quote is on its way. */
  loading?: boolean;
  /** The route cannot take the typed amount: the row says so and cannot be picked. */
  unavailable?: boolean;
  selected: boolean;
}

/** The time that the picked row shows its mark before the list closes. */
const PICK_HOLD_MS = 70;

/** The old content is gone at once; the new one comes in while the rows under it still move. */
const FADE_OUT = { duration: durations.exit, ease: 'linear' } as const;
const FADE_IN = { duration: durations.fast, delay: 0.06, ease: easings.easeOutCubic } as const;
const HIDDEN = { opacity: 0, transition: FADE_OUT, transitionEnd: { visibility: 'hidden' } } as const;
const SHOWN = { opacity: 1, visibility: 'visible', transition: FADE_IN } as const;

/** One of the texts that take turns in the same place. The one on its way out is no longer read, nor found by a test. */
const Turn: React.FC<{ className?: string; 'data-testid'?: string; children: React.ReactNode }> = ({
  className,
  'data-testid': dataTestId,
  children
}) => {
  const present = useIsPresent();
  return (
    <motion.span
      aria-hidden={present ? undefined : true}
      className={className}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1, transition: FADE_IN }}
      exit={{ opacity: 0, transition: FADE_OUT }}
      data-testid={present ? dataTestId : undefined}
    >
      {children}
    </motion.span>
  );
};

export interface DepositRoutePickerProps {
  /** The routes that can take the pair, in the order to show them. With one, the row is not a control. */
  routes: readonly DepositRouteOption[];
  /** The chosen route's name. */
  routeName: string;
  /** The chosen route's arrival time, already translated. */
  arrivesIn?: string;
  /** What arrives: each amount has its logo and its number of digits. */
  receivedToken: DepositTokenDisplay;
  onSelect: (id: string) => void;
  /** Mounts with the list open and closes it: the page that takes over from the one where the route was picked. */
  closeOnMount?: boolean;
  /** The chosen route's fee rows, which the list of routes takes the place of. */
  fees: React.ReactNode;
  /** The total under the fees. */
  total: React.ReactNode;
  /** What follows the total (a field, notices). Hidden while the list is open. */
  children?: React.ReactNode;
}

/**
 * The Route row of the deposit receipt, and the choice it opens in place: the fee rows give way to one row for each
 * route, and the total slides down to make room. What is under the row moves with a transform alone, so nothing is
 * laid out again while it moves.
 */
export const DepositRoutePicker: React.FC<DepositRoutePickerProps> = ({
  routes,
  routeName,
  arrivesIn,
  receivedToken,
  onSelect,
  closeOnMount = false,
  fees,
  total,
  children
}) => {
  const { t } = useTranslation();
  const reduce = useReducedMotion();
  const listId = useId();
  const canChoose = routes.length > 1;
  const [openState, setOpen] = useState(closeOnMount);
  const open = openState && canChoose;
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    if (closeOnMount) closeTimer.current = setTimeout(() => setOpen(false), PICK_HOLD_MS);
    return () => clearTimeout(closeTimer.current);
    // Only the first render opens and closes on its own.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // In the overlay tier, as a sheet: ahead of the page's own back handler, and never in the way of its swipe down.
  useMobileBackHandler(
    () => {
      if (!open) return false;
      setOpen(false);
      return true;
    },
    [open],
    { overlay: true }
  );

  // Quotes that land while the list is open must not move a row from under the finger.
  const openOrder = useRef<readonly string[] | null>(null);
  if (!open) openOrder.current = null;
  else if (openOrder.current === null) openOrder.current = routes.map(route => route.id);
  const order = openOrder.current;
  const rank = (id: string) => {
    if (order === null) return 0;
    const index = order.indexOf(id);
    return index === -1 ? order.length : index;
  };
  const rows = order === null ? routes : [...routes].sort((a, b) => rank(a.id) - rank(b.id));

  const feesRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const y = useMotionValue(0);
  const settled = useRef<{ fees: number; target: number } | null>(null);
  // After every render: the fee rows can change in number with the route, and the list with its text.
  useLayoutEffect(() => {
    const feesHeight = feesRef.current?.offsetHeight ?? 0;
    const target = open ? (listRef.current?.offsetHeight ?? 0) - feesHeight : 0;
    const last = settled.current;
    settled.current = { fees: feesHeight, target };
    if (last === null) {
      y.jump(target);
      return;
    }
    const moving = last.target !== y.get();
    const shift = last.fees - feesHeight;
    // The fee rows are in the flow, so a change in their height is taken back here while the total is off its place.
    if (shift !== 0 && (open || moving)) y.jump(y.get() + shift);
    if (target !== y.get() && (target !== last.target || (moving && shift !== 0))) {
      animate(y, target, resolveTransition(reduce, springs.snappy));
    }
  });

  const pick = (route: DepositRouteOption) => {
    clearTimeout(closeTimer.current);
    hapticSelection();
    if (!route.selected) onSelect(route.id);
    closeTimer.current = setTimeout(() => setOpen(false), route.selected ? 0 : PICK_HOLD_MS);
  };

  const label = (
    <span className={s.RT_LABEL}>
      <span className="grid">
        <AnimatePresence initial={false}>
          <Turn key={open ? 'choose' : 'route'} className="[grid-area:1/1]">
            {open ? t('depositFlowChooseRoute') : t('route')}
          </Turn>
        </AnimatePresence>
      </span>
      <span className="grid">
        <AnimatePresence initial={false}>
          {!open && arrivesIn !== undefined && (
            <Turn key={arrivesIn} className={cn(s.RT_SMALL, '[grid-area:1/1]')} data-testid="deposit-receipt-arrival">
              {arrivesIn}
            </Turn>
          )}
        </AnimatePresence>
      </span>
    </span>
  );

  return (
    <MotionConfig reducedMotion="user">
      {/* One element, so the card draws no hairlines of its own between the parts that move. */}
      <div>
        <div data-testid="deposit-receipt-route" className="border-b border-hairline">
          {canChoose ? (
            <button
              type="button"
              aria-expanded={open}
              aria-controls={listId}
              onClick={() => {
                clearTimeout(closeTimer.current);
                hapticLight();
                setOpen(!open);
              }}
              className={s.RT_ROW}
              data-testid="deposit-route-change"
            >
              {label}
              <span className={s.RT_PILL}>
                {/* The outline is its own layer, so it takes the new name's width without stretching the name. */}
                <motion.span
                  aria-hidden="true"
                  layout
                  layoutDependency={routeName}
                  transition={resolveTransition(reduce, springs.snappy)}
                  className={s.RT_PILL_EDGE}
                  style={{ borderRadius: 18 }}
                />
                <span className="relative">
                  <AnimatePresence initial={false} mode="popLayout">
                    <Turn key={routeName} className="block whitespace-nowrap">
                      {routeName}
                    </Turn>
                  </AnimatePresence>
                </span>
                <motion.span
                  aria-hidden="true"
                  className="relative flex"
                  initial={false}
                  animate={{ rotate: open ? 180 : 0 }}
                  transition={resolveTransition(reduce, springs.snappy)}
                >
                  <Icon name={IconName.ChevronDown} fill="currentColor" className={s.ICON_14} />
                </motion.span>
              </span>
            </button>
          ) : (
            <div className={s.RT_ROW}>
              {label}
              <span className="text-value text-ink">{routeName}</span>
            </div>
          )}
        </div>

        <div className="relative">
          <motion.div
            ref={feesRef}
            initial={false}
            animate={open ? HIDDEN : SHOWN}
            className="divide-y divide-hairline border-b border-hairline [&_[data-slot=value]]:min-h-6"
            data-testid="deposit-receipt-fees"
          >
            {fees}
          </motion.div>
          <AnimatePresence initial={false}>
            {open && (
              <motion.div
                key="routes"
                ref={listRef}
                id={listId}
                role="radiogroup"
                aria-label={t('depositFlowChooseRoute')}
                className="absolute inset-x-0 top-0"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1, transition: FADE_IN }}
                exit={{ opacity: 0, pointerEvents: 'none', transition: FADE_OUT }}
                data-testid="deposit-route-list"
              >
                {rows.map(route => {
                  const checked = route.selected && !route.unavailable;
                  return (
                    <button
                      key={route.id}
                      type="button"
                      role="radio"
                      aria-checked={checked}
                      disabled={route.unavailable}
                      onClick={() => pick(route)}
                      className={s.RT_OPTION}
                      data-testid={`deposit-route-${route.id}`}
                    >
                      <span aria-hidden="true" className={cn(s.RT_MARK, route.unavailable && 'border-dashed')}>
                        {checked && (
                          <motion.span
                            className={s.RT_MARK_ON}
                            initial={{ opacity: 0, scale: 0.6 }}
                            animate={{ opacity: 1, scale: 1 }}
                            transition={{ duration: durations.exit }}
                          >
                            <Icon name={IconName.Checkmark} fill="currentColor" className={s.ICON_12} />
                          </motion.span>
                        )}
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col">
                        <b className={cn(s.RT_NAME, route.unavailable && 'text-muted')}>{route.name}</b>
                        <small className={s.RT_SMALL}>
                          {route.unavailable ? t('depositFlowRouteUnavailable') : route.arrivesIn}
                        </small>
                      </span>
                      {!route.unavailable && route.received !== undefined && (
                        <b className={cn(s.RT_NAME, 'flex shrink-0 items-center gap-2 tabular-nums')}>
                          <TokenLogo faucetId={receivedToken.logoFaucetId} size="sm" className="shrink-0" />
                          <DepositAmount
                            value={route.received}
                            symbol={receivedToken.symbol}
                            symbolClassName="sr-only"
                            rounding="down"
                          />
                        </b>
                      )}
                      {!route.unavailable && route.received === undefined && route.loading && (
                        <small className={cn(s.RT_SMALL, 'shrink-0')}>{t('loading')}</small>
                      )}
                    </button>
                  );
                })}
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        <motion.div style={{ y }} className="relative will-change-transform">
          {total}
          <motion.div initial={false} animate={open ? HIDDEN : SHOWN}>
            {children}
          </motion.div>
        </motion.div>
      </div>
    </MotionConfig>
  );
};
