import React, { useId, useRef, useState } from 'react';

import { animate, motion, type MotionValue, useReducedMotion, useTransform } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { usePageActive } from 'app/layouts/page-active';
import { durations, easings, resolveTransition, springs, useMotion } from 'lib/animation';
import { type CrowdLevel, GOOD_CROWD, STRONG_CROWD } from 'lib/private-bridge/privacy';
import type { PrivateBridgeCrowdPoint } from 'lib/remote-config/schema';
import { cn } from 'lib/ui/util';

import { clamp } from './bread';
import { crowdLine, lineAt, MAX_HOURS, MIN_HOURS, pathOf, toHours, useSize } from './crowd-line';
import { LoafDisc } from './Loaf';
import { levelText } from './words';

export interface WaitChartProps {
  crowd: readonly PrivateBridgeCrowdPoint[];
  /** Where the handle is now, in hours. It moves smoothly between whole hours. */
  position: MotionValue<number>;
  /** The selected whole hour. */
  hours: number;
  /** The hour under the handle, for the marks that are bold. */
  shownHours: number;
  level: CrowdLevel;
  valueText: string;
  onHoursChange: (hours: number) => void;
}

const MARGIN = { left: 70, right: 18, top: 16, bottom: 38 };
/** The hour of the two line names. They fade out when the handle comes near. */
const NAMES_AT = 43;
const LEVELS: readonly CrowdLevel[] = ['low', 'good', 'strong'];
/** The handle holds a little at these hours. */
const MAGNETS = [
  { at: 24, reach: 2.2 },
  { at: 12, reach: 1 },
  { at: 48, reach: 1.2 },
  { at: 72, reach: 1.2 }
];
export const isMarkedHour = (hours: number) => MAGNETS.some(({ at }) => at === hours);
/** A finger must move this far to the side before a touch on the chart is a drag. A move up or down scrolls. */
const DRAG_START_PX = 6;
/** A touch this near to the handle takes the handle without a jump. */
const GRAB_HOURS = 5;

function pull(hours: number): number {
  const magnet = MAGNETS.find(({ at, reach }) => Math.abs(hours - at) < reach);
  if (!magnet) return hours;
  const away = hours - magnet.at;
  return magnet.at + away * (away / magnet.reach) ** 2;
}

function hoursForKey(key: string, hours: number): number | undefined {
  switch (key) {
    case 'ArrowRight':
    case 'ArrowUp':
      return hours + 1;
    case 'ArrowLeft':
    case 'ArrowDown':
      return hours - 1;
    case 'PageUp':
      return hours + 6;
    case 'PageDown':
      return hours - 6;
    case 'Home':
      return MIN_HOURS;
    case 'End':
      return MAX_HOURS;
    default:
      return undefined;
  }
}

interface Gesture {
  pointer: number;
  startX: number;
  from: number;
  grab: number;
  dragging: boolean;
}

/** The wait against the crowd, with a loaf as the handle. The loaf stays on the line of a typical day. */
export const WaitChart: React.FC<WaitChartProps> = ({
  crowd,
  position,
  hours,
  shownHours,
  level,
  valueText,
  onHoursChange
}) => {
  const { t } = useTranslation();
  const reduce = useReducedMotion();
  const { ref, w, h } = useSize<HTMLDivElement>();
  const knobRef = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const [dragging, setDragging] = useState(false);
  const [touched, setTouched] = useState(false);

  const line = crowdLine(crowd);
  const highest = Math.max(STRONG_CROWD * 1.4, (line.at(-1)?.typical ?? 0) * 1.055);
  const plotWidth = Math.max(1, w - MARGIN.left - MARGIN.right);
  const x = (at: number) => MARGIN.left + (at / MAX_HOURS) * plotWidth;
  const y = (count: number) => h - MARGIN.bottom - (count / highest) * (h - MARGIN.top - MARGIN.bottom);

  const select = (next: number) => {
    setTouched(true);
    const target = toHours(next);
    if (target !== hours) onHoursChange(target);
  };
  const springTo = (target: number) => {
    animate(position, target, resolveTransition(reduce, springs.snappy));
  };
  const hoursAt = (clientX: number) => {
    const box = ref.current?.getBoundingClientRect();
    // A page in a transition can be scaled, so the pixels of the screen are not the pixels of the chart.
    const scale = box && w ? box.width / w : 1;
    return ((clientX - (box?.left ?? 0)) / scale - MARGIN.left) * (MAX_HOURS / plotWidth);
  };
  const follow = ({ clientX }: React.PointerEvent, { grab }: Gesture) => {
    const target = clamp(pull(hoursAt(clientX) + grab), MIN_HOURS, MAX_HOURS);
    // A handle that is still on its way continues on the spring. After that, it stays under the finger.
    if (Math.abs(target - position.get()) > GRAB_HOURS || position.isAnimating()) springTo(target);
    else position.set(target);
    select(target);
  };

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || gesture.current) return;
    const onKnob = event.target instanceof Node && Boolean(knobRef.current?.contains(event.target));
    const away = position.get() - hoursAt(event.clientX);
    const next: Gesture = {
      pointer: event.pointerId,
      startX: event.clientX,
      from: hours,
      grab: Math.abs(away) < GRAB_HOURS ? away : 0,
      dragging: onKnob || event.pointerType === 'mouse'
    };
    gesture.current = next;
    if (!next.dragging) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
    follow(event, next);
  };
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const current = gesture.current;
    if (current?.pointer !== event.pointerId) return;
    if (!current.dragging) {
      if (Math.abs(event.clientX - current.startX) < DRAG_START_PX) return;
      current.dragging = true;
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragging(true);
    }
    follow(event, current);
  };
  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    const current = gesture.current;
    if (current?.pointer !== event.pointerId) return;
    follow(event, current);
    gesture.current = null;
    setDragging(false);
    springTo(toHours(pull(hoursAt(event.clientX) + current.grab)));
  };
  /** The system took the touch, for example for a scroll. The wait goes back to what it was. */
  const onPointerCancel = (event: React.PointerEvent<HTMLDivElement>) => {
    const current = gesture.current;
    if (current?.pointer !== event.pointerId) return;
    gesture.current = null;
    setDragging(false);
    springTo(current.from);
    if (current.from !== hours) onHoursChange(current.from);
  };
  const onKeyDown = (event: React.KeyboardEvent) => {
    const next = hoursForKey(event.key, hours);
    if (next === undefined) return;
    event.preventDefault();
    springTo(toHours(next));
    select(next);
  };

  const place = (at: number) => clamp(at, MIN_HOURS, MAX_HOURS);
  const knobX = useTransform(position, at => x(place(at)));
  const knobY = useTransform(position, at => y(lineAt(line, place(at), 'typical')));

  return (
    <div
      ref={ref}
      data-testid="private-bridge-chart"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      className={cn(
        'relative mt-2 max-h-[350px] min-h-[150px] w-full flex-1 touch-pan-y select-none',
        dragging ? 'cursor-grabbing' : 'cursor-grab'
      )}
    >
      {w > 0 && (
        <Plot line={line} x={x} y={y} w={w} h={h} highest={highest} shown={shownHours} level={level} at={knobX}>
          <Reading line={line} x={x} y={y} position={position} />
        </Plot>
      )}
      <motion.div
        ref={knobRef}
        role="slider"
        tabIndex={0}
        aria-label={t('privateBridgeWaitSlider')}
        aria-orientation="horizontal"
        aria-valuemin={MIN_HOURS}
        aria-valuemax={MAX_HOURS}
        aria-valuenow={hours}
        aria-valuetext={valueText}
        onKeyDown={onKeyDown}
        style={{ x: knobX, y: knobY }}
        className={cn(
          'group absolute top-0 left-0 -mt-[26px] -ml-[26px] flex size-[52px] touch-none items-center justify-center rounded-full outline-none',
          w === 0 && 'invisible'
        )}
      >
        <motion.span
          animate={{ scale: dragging ? 1.16 : 1 }}
          transition={useMotion(springs.snappy)}
          className="rounded-full border-3 border-page shadow-dialog group-focus-visible:ring-3 group-focus-visible:ring-ink"
        >
          <LoafDisc className="size-9" loafClassName="w-[22px]" />
        </motion.span>
        {!touched && !reduce && <Nudge atStart={hours === MIN_HOURS} atEnd={hours === MAX_HOURS} />}
      </motion.div>
    </div>
  );
};

/** Two small arrows that show the direction of the drag, until the first touch. */
const Nudge: React.FC<{ atStart: boolean; atEnd: boolean }> = ({ atStart, atEnd }) => {
  const active = usePageActive();
  const arrow = (step: number) => ({
    animate: { x: active ? [0, step, 0] : 0 },
    transition: { duration: durations.shimmer, ease: easings.easeInOut, repeat: active ? Infinity : 0 }
  });
  return (
    <span aria-hidden="true" className="pointer-events-none absolute inset-0 text-accent-tint-ink">
      {!atStart && (
        <motion.span {...arrow(-4)} className="absolute top-[18px] -left-[11px]">
          <Icon name={IconName.ChevronLeftLucide} size="xs" fill="none" />
        </motion.span>
      )}
      {!atEnd && (
        <motion.span {...arrow(4)} className="absolute top-[18px] -right-[11px]">
          <Icon name={IconName.ChevronRightLucide} size="xs" fill="none" />
        </motion.span>
      )}
    </span>
  );
};

interface PlotScale {
  line: readonly PrivateBridgeCrowdPoint[];
  x: (hours: number) => number;
  y: (count: number) => number;
}

interface PlotProps extends PlotScale {
  w: number;
  h: number;
  highest: number;
  shown: number;
  level: CrowdLevel;
  /** The horizontal place of the handle. The picture is strong before it and pale after it. */
  at: MotionValue<number>;
  children: React.ReactNode;
}

const Plot: React.FC<PlotProps> = ({ line, x, y, w, h, highest, shown, level, at, children }) => {
  const { t } = useTranslation();
  const clip = useId();
  const ground = y(0);
  const typical = pathOf(line, 'typical', x, y);
  const quiet = pathOf(line, 'quiet', x, y);
  const back = pathOf([...line].reverse(), 'quiet', x, y).replace('M', 'L');
  const area = `${quiet}L${x(MAX_HOURS)} ${ground}L${x(0)} ${ground}Z`;
  const layer = (selected: boolean) => (
    <g className={cn('stroke-accent-send', !selected && 'opacity-40')} strokeLinecap="round" strokeLinejoin="round">
      <path d={area} stroke="none" className={cn('fill-accent-send', selected ? 'opacity-40' : 'opacity-30')} />
      <path d={`${typical}${back}Z`} stroke="none" className="fill-accent-send opacity-20" />
      <path d={quiet} fill="none" strokeWidth={2} />
      <path d={typical} fill="none" strokeWidth={3} />
    </g>
  );
  const floors = [0, GOOD_CROWD, STRONG_CROWD, highest];
  const ticks = [
    { at: 0, text: t('privateBridgeTickNow'), left: x(0) - 8, anchor: 'start' },
    { at: 12, text: t('privateBridgeTickHours', { hours: 12 }), left: x(12), anchor: 'middle' },
    { at: 24, text: t('privateBridgeTickOneDay'), left: x(24), anchor: 'middle' },
    { at: 48, text: t('privateBridgeTickDays', { days: 2 }), left: x(48), anchor: 'middle' },
    { at: 72, text: t('privateBridgeTickDays', { days: 3 }), left: w - 4, anchor: 'end' }
    // On a narrow screen, long words at 0 and 12 hours would touch, so the 12 hours go. A letter is about 7 px wide.
  ].filter(({ at: hour, text }, _, all) => {
    const start = all[0]?.text.length ?? 0;
    return hour !== 12 || (start + text.length / 2) * 7 < x(12) - x(0) + 8;
  });
  const textClass = (strong: boolean) => (strong ? 'fill-ink font-extrabold' : 'fill-muted font-semibold');

  return (
    <svg aria-hidden="true" className="absolute inset-0 h-full w-full overflow-visible text-[12px]">
      <defs>
        <clipPath id={clip}>
          <motion.rect x={0} y={-20} width={at} height={h + 40} />
        </clipPath>
      </defs>
      <line x1={x(0)} x2={x(MAX_HOURS)} y1={ground} y2={ground} className="stroke-hairline" />
      <line
        x1={x(0)}
        x2={x(MAX_HOURS)}
        y1={y(STRONG_CROWD)}
        y2={y(STRONG_CROWD)}
        strokeDasharray="2 4"
        className="stroke-muted opacity-55"
      />
      {layer(false)}
      <g clipPath={`url(#${clip})`}>{layer(true)}</g>
      {LEVELS.map((name, index) => {
        const bottom = y(floors[index] ?? 0);
        const top = y(floors[index + 1] ?? highest);
        const on = name === level;
        return (
          <React.Fragment key={name}>
            <rect
              x={MARGIN.left - 25}
              y={top + 1}
              width={4}
              height={Math.max(3, bottom - top - 2)}
              rx={2}
              className={on ? 'fill-accent-send' : 'fill-fill-pressed'}
            />
            <text x={MARGIN.left - 31} y={(top + bottom) / 2 + 4} textAnchor="end" className={textClass(on)}>
              {levelText(t, name)}
            </text>
          </React.Fragment>
        );
      })}
      {ticks.map(tick => (
        <text key={tick.at} x={tick.left} y={h - 5} textAnchor={tick.anchor} className={textClass(tick.at === shown)}>
          {tick.text}
        </text>
      ))}
      {children}
    </svg>
  );
};

/** The parts that move with the handle: the names of the lines, the guide and the mark of a quiet day. */
const Reading: React.FC<PlotScale & { position: MotionValue<number> }> = ({ line, x, y, position }) => {
  const { t } = useTranslation();
  const left = useTransform(position, x);
  const typicalY = useTransform(position, at => y(lineAt(line, at, 'typical')));
  const quietY = useTransform(position, at => y(lineAt(line, at, 'quiet')));
  const guideTop = useTransform(typicalY, top => Math.min(top + 20, y(0)));
  const dotOpacity = useTransform(() => (quietY.get() - typicalY.get() > 26 ? 1 : 0));
  const typicalName = useTransform(position, at => clamp((Math.abs(at - NAMES_AT) - 11) / 4, 0, 1));
  const quietName = useTransform(position, at => clamp((Math.abs(at - NAMES_AT) - 8) / 3, 0, 1));
  const typicalTop = y(lineAt(line, NAMES_AT, 'typical'));
  const quietTop = y(lineAt(line, NAMES_AT, 'quiet'));
  const nameClass = 'fill-muted font-semibold';
  return (
    <>
      <motion.text
        x={x(NAMES_AT)}
        y={typicalTop - 15}
        textAnchor="middle"
        style={{ opacity: typicalName }}
        className={nameClass}
      >
        {t('privateBridgeTypicalDay')}
      </motion.text>
      {quietTop - typicalTop > 26 && (
        <motion.text
          x={x(NAMES_AT)}
          y={quietTop - 13}
          textAnchor="middle"
          style={{ opacity: quietName }}
          className={nameClass}
        >
          {t('privateBridgeQuietDay')}
        </motion.text>
      )}
      <motion.line
        x1={left}
        x2={left}
        y1={guideTop}
        y2={y(0)}
        strokeWidth={2}
        strokeLinecap="round"
        className="stroke-card-orange opacity-75"
      />
      <motion.circle
        cx={left}
        cy={quietY}
        r={5}
        strokeWidth={2.5}
        style={{ opacity: dotOpacity }}
        className="fill-accent-send stroke-page"
      />
    </>
  );
};
