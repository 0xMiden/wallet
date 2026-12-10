import React, { KeyboardEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { useReducedMotion } from 'framer-motion';

import { Icon, IconName } from 'app/icons/v2';
import {
  cancelSpring,
  isPrimaryPress,
  playSpring,
  tabBarMotion,
  useCompositorPress,
  useCompositorTabIconPop
} from 'lib/animation';
import { hapticSelection } from 'lib/mobile/haptics';
import { cn } from 'lib/ui/util';

import { radioGroupKeyTarget } from './radio-group-keys';
import { useMouseDragScroll } from './use-mouse-drag-scroll';

export type MarketLensId = 'pulse' | 'spot' | 'perps' | 'predictions';

export interface MarketLensOption {
  id: MarketLensId;
  label: string;
  badge?: string | number;
  icon?: IconName;
  disabled?: boolean;
  'data-testid'?: string;
}

export interface MarketsLensRailProps {
  options: readonly MarketLensOption[];
  value: MarketLensId;
  onChange: (id: MarketLensId) => void;
  variant?: 'compact' | 'command';
  searchMode?: boolean;
  ariaLabel: string;
  className?: string;
  'data-testid'?: string;
}

const BUBBLE_INSET_X = 0;
const BUBBLE_INSET_Y = 4;
const SIZE_TOLERANCE_PX = 1;
const LENS_PRESS_SCALE = 0.96;

const LENS_OPTICS: ReadonlyArray<{
  id: MarketLensId;
  sheenClass: string;
  rimClass: string;
  activeInkClass: string;
}> = [
  {
    id: 'pulse',
    sheenClass: 'lens-sheen-pulse',
    rimClass: 'ring-hairline',
    activeInkClass: 'text-ink'
  },
  {
    id: 'spot',
    sheenClass: 'lens-sheen-spot',
    rimClass: 'ring-accent-primary/25 dark:ring-accent-primary/30',
    activeInkClass: 'text-accent-tint-ink'
  },
  {
    id: 'perps',
    sheenClass: 'lens-sheen-perps',
    rimClass: 'ring-accent-perps/25 dark:ring-accent-perps/30',
    activeInkClass: 'text-accent-perps-ink'
  },
  {
    id: 'predictions',
    sheenClass: 'lens-sheen-predictions',
    rimClass: 'ring-accent-predictions/25 dark:ring-accent-predictions/30',
    activeInkClass: 'text-accent-predictions-ink'
  }
];

const ACTIVE_INK_BY_ID: Readonly<Record<MarketLensId, string>> = Object.fromEntries(
  LENS_OPTICS.map(entry => [entry.id, entry.activeInkClass])
) as Record<MarketLensId, string>;

function slideFrame(first: DOMRect, last: { x: number; y: number; width: number; height: number }) {
  const dx = first.left + first.width / 2 - (last.x + last.width / 2);
  const dy = first.top + first.height / 2 - (last.y + last.height / 2);
  const resized =
    Math.abs(first.width - last.width) > SIZE_TOLERANCE_PX || Math.abs(first.height - last.height) > SIZE_TOLERANCE_PX;
  const sx = first.width / Math.max(1, last.width) - 1;
  const sy = first.height / Math.max(1, last.height) - 1;
  const travel = Math.max(
    Math.hypot(dx, dy),
    resized ? Math.max(Math.abs(first.width - last.width), Math.abs(first.height - last.height)) : 0
  );
  const frame = (value: number): Keyframe => {
    if (value === 0) return { transform: 'none' };
    const r = travel > 0 ? value / travel : 0;
    const scale = resized ? ` scale(${1 + sx * r}, ${1 + sy * r})` : '';
    return { transform: `translate(${dx * r}px, ${dy * r}px)${scale}` };
  };
  return { travel, frame };
}

interface LensButtonProps {
  option: MarketLensOption;
  active: boolean;
  tabbable: boolean;
  variant: 'compact' | 'command';
  searchMode: boolean;
  onSelect: (id: MarketLensId) => void;
  onPressStart: () => void;
  onPressEnd: () => void;
  registerRef: (id: MarketLensId, el: HTMLButtonElement | null) => void;
}

const LensButton: React.FC<LensButtonProps> = ({
  option,
  active,
  tabbable,
  variant,
  searchMode,
  onSelect,
  onPressStart,
  onPressEnd,
  registerRef
}) => {
  const reduceMotion = useReducedMotion();
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const iconRef = useRef<HTMLSpanElement>(null);

  const buttonPress = useCompositorPress(btnRef, {
    scale: LENS_PRESS_SCALE,
    transition: tabBarMotion.press,
    enabled: !reduceMotion && !option.disabled
  });

  useCompositorTabIconPop(iconRef, active && !searchMode && Boolean(option.icon));

  const handleClick = () => {
    if (option.disabled || active) return;
    hapticSelection();
    onSelect(option.id);
  };

  const handlePointerEnd = () => {
    buttonPress.onPointerUp();
    if (active) onPressEnd();
  };

  const accessibleLabel = option.badge !== undefined ? `${option.label}, ${option.badge}` : undefined;

  return (
    <button
      ref={el => {
        btnRef.current = el;
        registerRef(option.id, el);
      }}
      type="button"
      role="radio"
      aria-checked={active}
      aria-label={accessibleLabel}
      tabIndex={tabbable ? 0 : -1}
      disabled={option.disabled}
      data-testid={option['data-testid'] ?? `markets-lens-${option.id}`}
      onClick={handleClick}
      onKeyDown={e => {
        if ((e.key === 'Enter' || e.key === ' ') && !option.disabled) {
          e.preventDefault();
          handleClick();
        }
      }}
      onPointerDown={e => {
        if (option.disabled || !isPrimaryPress(e)) return;
        buttonPress.onPointerDown(e);
        if (active) onPressStart();
      }}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
      onPointerLeave={handlePointerEnd}
      onBlur={handlePointerEnd}
      className={cn(
        'relative z-10 flex h-11 min-w-11 shrink-0 items-center justify-center rounded-full whitespace-nowrap',
        variant === 'compact' ? 'grow shrink-0 basis-auto gap-1 px-2.5' : 'gap-1.5 px-3.5',
        'motion-safe:transition-colors motion-safe:duration-200',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-primary/40',
        'disabled:cursor-default disabled:opacity-45',
        active ? ACTIVE_INK_BY_ID[option.id] : 'text-lens-muted [@media(hover:hover)]:hover:text-ink'
      )}
    >
      {option.icon && variant === 'command' && (
        <span ref={iconRef} className="flex size-[15px] shrink-0 items-center justify-center [&>svg]:size-full">
          <Icon name={option.icon} size="xs" />
        </span>
      )}
      <span className="text-pill font-semibold whitespace-nowrap">{option.label}</span>
      {option.badge !== undefined && (
        <span
          aria-hidden="true"
          data-testid={`markets-lens-count-${option.id}`}
          className={cn('text-badge font-medium tabular-nums', active ? 'opacity-90' : 'text-lens-muted')}
        >
          {option.badge}
        </span>
      )}
    </button>
  );
};

export const MarketsLensRail: React.FC<MarketsLensRailProps> = ({
  options,
  value,
  onChange,
  variant = 'compact',
  searchMode = false,
  ariaLabel,
  className,
  'data-testid': dataTestId = 'markets-lens-rail'
}) => {
  const reduceMotion = useReducedMotion();
  const scrollRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef(new Map<MarketLensId, HTMLButtonElement>());
  const slotRef = useRef<HTMLSpanElement>(null);
  const bubbleRef = useRef<HTMLSpanElement>(null);
  const shownAt = useRef<MarketLensId | null>(null);
  const [edges, setEdges] = useState({ left: false, right: false });

  const [pressed, setPressed] = useState(false);

  const optionsKey = options.map(o => `${o.id}:${o.label}:${o.badge ?? ''}`).join('\n');

  const registerRef = useCallback((id: MarketLensId, el: HTMLButtonElement | null) => {
    if (el) tabsRef.current.set(id, el);
    else tabsRef.current.delete(id);
  }, []);

  const slotPress = useCompositorPress(slotRef, {
    scale: LENS_PRESS_SCALE,
    transition: tabBarMotion.press,
    enabled: !reduceMotion
  });

  const handleSlotPressStart = useCallback(() => {
    setPressed(true);
    slotPress.onPointerDown();
  }, [slotPress]);

  const handleSlotPressEnd = useCallback(() => {
    setPressed(false);
    slotPress.onPointerUp();
  }, [slotPress]);

  const syncScrollEdges = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const maxScroll = el.scrollWidth - el.clientWidth;
    if (maxScroll <= 2) {
      setEdges(prev => (prev.left || prev.right ? { left: false, right: false } : prev));
      return;
    }
    const offset = Math.abs(el.scrollLeft);
    const left = offset > 2;
    const right = offset < maxScroll - 2;
    setEdges(prev => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  const mouseDrag = useMouseDragScroll(scrollRef, edges.left || edges.right);

  const placeSlot = useCallback(
    (animateSlide: boolean, skipUnchanged = false) => {
      const slot = slotRef.current;
      const el = bubbleRef.current;
      const track = trackRef.current;
      const tab = tabsRef.current.get(value);
      if (!slot || !el || !tab || !track) {
        if (slot) slot.hidden = true;
        shownAt.current = null;
        if (el) cancelSpring(el);
        return;
      }

      const lensChanged = shownAt.current !== null && shownAt.current !== value;
      const slides = animateSlide && lensChanged && !reduceMotion;
      const first = slides ? el.getBoundingClientRect() : null;
      if (lensChanged) setPressed(false);
      if (first) {
        cancelSpring(slot);
        slot.style.removeProperty('transform');
      }

      const trackRect = track.getBoundingClientRect();
      const target = tab.getBoundingClientRect();
      const width = Math.max(0, tab.offsetWidth - 2 * BUBBLE_INSET_X);
      const height = Math.max(0, tab.offsetHeight - 2 * BUBBLE_INSET_Y);
      const left =
        trackRect.width > 0
          ? (target.left + target.right) / 2 - trackRect.left - width / 2 + BUBBLE_INSET_X
          : tab.offsetLeft + BUBBLE_INSET_X;
      const top =
        trackRect.height > 0
          ? (target.top + target.bottom) / 2 - trackRect.top - height / 2
          : tab.offsetTop + BUBBLE_INSET_Y;
      if (
        skipUnchanged &&
        !reduceMotion &&
        !slot.hidden &&
        Math.abs(parseFloat(slot.style.left) - left) <= SIZE_TOLERANCE_PX &&
        Math.abs(parseFloat(slot.style.top) - top) <= SIZE_TOLERANCE_PX &&
        Math.abs(parseFloat(slot.style.width) - width) <= SIZE_TOLERANCE_PX &&
        Math.abs(parseFloat(slot.style.height) - height) <= SIZE_TOLERANCE_PX
      ) {
        return;
      }

      slot.hidden = false;
      slot.style.left = `${left}px`;
      slot.style.top = `${top}px`;
      slot.style.width = `${width}px`;
      slot.style.height = `${height}px`;
      shownAt.current = value;

      if (!first) {
        cancelSpring(el);
        return;
      }

      const last = {
        x: trackRect.width > 0 ? trackRect.left + left : target.left + BUBBLE_INSET_X,
        y: trackRect.height > 0 ? trackRect.top + top : target.top + BUBBLE_INSET_Y,
        width,
        height
      };
      const { travel, frame } = slideFrame(first, last);
      playSpring(el, tabBarMotion.highlight, travel, 0, frame, 'px');
    },
    [value, reduceMotion]
  );

  useLayoutEffect(() => {
    placeSlot(true);
    syncScrollEdges();
    const activeTab = tabsRef.current.get(value);
    const scroller = scrollRef.current;
    if (activeTab && scroller && scroller.scrollWidth > scroller.clientWidth + 2) {
      const sRect = scroller.getBoundingClientRect();
      const tRect = activeTab.getBoundingClientRect();
      let nextScrollLeft = scroller.scrollLeft;
      if (tRect.left < sRect.left + 8) {
        nextScrollLeft -= sRect.left + 8 - tRect.left;
      } else if (tRect.right > sRect.right - 8) {
        nextScrollLeft += tRect.right - (sRect.right - 8);
      }
      if (nextScrollLeft !== scroller.scrollLeft) {
        if (typeof scroller.scrollTo === 'function') {
          scroller.scrollTo({ left: nextScrollLeft, behavior: reduceMotion ? 'auto' : 'smooth' });
        } else {
          scroller.scrollLeft = nextScrollLeft;
        }
      }
    }
  }, [value, optionsKey, reduceMotion, placeSlot, syncScrollEdges]);

  useEffect(() => {
    const track = trackRef.current;
    if (!track || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => {
      syncScrollEdges();
      placeSlot(false, true);
    });
    observer.observe(track);
    if (scrollRef.current) observer.observe(scrollRef.current);
    const activeTab = tabsRef.current.get(value);
    if (activeTab) observer.observe(activeTab);
    return () => observer.disconnect();
  }, [value, optionsKey, placeSlot, syncScrollEdges]);

  useEffect(() => {
    const el = bubbleRef.current;
    return () => {
      if (el) cancelSpring(el);
    };
  }, []);

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const enabledIndices = options.flatMap((o, idx) => (o.disabled ? [] : [idx]));
    const activeElement = typeof document !== 'undefined' ? document.activeElement : null;
    const focusedIndex = options.findIndex(o => tabsRef.current.get(o.id) === activeElement);
    const originIndex = focusedIndex >= 0 ? focusedIndex : options.findIndex(o => o.id === value);
    const currentEnabledPos = Math.max(0, enabledIndices.indexOf(originIndex));
    const targetEnabledPos = radioGroupKeyTarget(e.key, enabledIndices.length, currentEnabledPos);
    if (targetEnabledPos === null) return;
    e.preventDefault();
    const nextOption = options[enabledIndices[targetEnabledPos]!];
    if (!nextOption) return;
    tabsRef.current.get(nextOption.id)?.focus();
    if (nextOption.id === value) return;
    hapticSelection();
    onChange(nextOption.id);
  };

  const tabStop =
    options.find(option => option.id === value && !option.disabled) ?? options.find(option => !option.disabled);

  return (
    <div
      data-testid={dataTestId}
      data-active-lens={value}
      data-variant={variant}
      data-search-mode={searchMode ? 'true' : 'false'}
      className={cn(
        'relative rounded-full bg-well shadow-well',
        variant === 'compact' ? 'w-full' : 'w-fit max-w-full',
        className
      )}
    >
      <div
        ref={scrollRef}
        role="radiogroup"
        aria-orientation="horizontal"
        aria-label={ariaLabel}
        onKeyDown={handleKeyDown}
        onScroll={syncScrollEdges}
        {...mouseDrag}
        className="overflow-x-auto overflow-y-hidden no-scrollbar touch-pan-x overscroll-x-contain rounded-full"
      >
        <div
          ref={trackRef}
          className={cn('relative flex h-11 items-center px-1', variant === 'compact' ? 'min-w-full w-fit' : 'w-max')}
        >
          <span ref={slotRef} hidden aria-hidden="true" className="pointer-events-none absolute z-0">
            <span
              ref={bubbleRef}
              data-pressed={pressed ? 'true' : 'false'}
              className={cn(
                'relative block size-full overflow-hidden rounded-full bg-lens-raised',
                pressed ? 'shadow-lens-pressed' : 'shadow-lens',
                'motion-safe:transition-shadow motion-safe:duration-150'
              )}
            >
              {LENS_OPTICS.map(entry => {
                const isCurrent = entry.id === value;
                return (
                  <React.Fragment key={entry.id}>
                    <span
                      data-lens-sheen={entry.id}
                      className={cn(
                        'pointer-events-none absolute inset-0 rounded-full',
                        'motion-safe:transition-opacity motion-safe:duration-200',
                        entry.sheenClass,
                        isCurrent ? 'opacity-100' : 'opacity-0'
                      )}
                    />
                    <span
                      className={cn(
                        'pointer-events-none absolute inset-0 rounded-full ring-1 ring-inset',
                        'motion-safe:transition-opacity motion-safe:duration-200',
                        entry.rimClass,
                        isCurrent ? 'opacity-100' : 'opacity-0'
                      )}
                    />
                  </React.Fragment>
                );
              })}
            </span>
          </span>

          {options.map(option => (
            <LensButton
              key={option.id}
              option={option}
              active={option.id === value}
              tabbable={option.id === tabStop?.id}
              variant={variant}
              searchMode={searchMode}
              onSelect={onChange}
              onPressStart={handleSlotPressStart}
              onPressEnd={handleSlotPressEnd}
              registerRef={registerRef}
            />
          ))}
        </div>
      </div>

      {edges.left && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-[1px] left-[1px] z-20 w-5 rounded-l-full bg-gradient-to-r from-well to-transparent"
        />
      )}
      {edges.right && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-[1px] right-[1px] z-20 w-5 rounded-r-full bg-gradient-to-l from-well to-transparent"
        />
      )}
    </div>
  );
};

export default MarketsLensRail;
