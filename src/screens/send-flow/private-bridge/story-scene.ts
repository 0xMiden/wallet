/**
 * The picture of the bread story at one moment. It depends on the time only, so the same function draws the film, a
 * jump to a scene and the still pictures for reduced motion.
 */
import {
  bump,
  clamp,
  CRUST,
  css,
  disc,
  drawCoin,
  drawLoaf,
  easeInOut,
  easeOut,
  easeOutBack,
  lerp,
  mix,
  ORANGE,
  type Pen,
  type Rgb,
  roundRect,
  span,
  write
} from './bread';

/** The start of each of the four scenes, and the end of the last one, in seconds. */
export const SCENE_CUTS = [0, 3.8, 8, 12.4, 16.6] as const;
const [, LOAF_AT, WAIT_AT, CROWD_AT, END_AT] = SCENE_CUTS;
export const STORY_END = END_AT;
/** The moment that shows each scene best as a still picture. */
export const STILL_TIMES = [3.4, 7.7, 12.1, 15.6] as const;

export const sceneAt = (time: number) => {
  if (time >= CROWD_AT) return 3;
  if (time >= WAIT_AT) return 2;
  return time >= LOAF_AT ? 1 : 0;
};

export interface StoryWords {
  you: string;
  everyone: string;
  hours: (count: number) => string;
  /** The destination, already short. */
  address: string;
  logo?: HTMLImageElement;
}

export interface StoryMoment {
  time: number;
  /** Runs on while the story is paused: people breathe and the eye blinks. */
  live: number;
  still: boolean;
}

type Point = readonly [number, number];

const DARK_CRUST: Rgb = [120, 60, 15];
/** The other people wear the account card colours. Orange is always the user. */
const COATS: readonly Rgb[] = [
  [96, 124, 146],
  [132, 117, 149],
  [119, 140, 114],
  [119, 115, 134],
  [145, 172, 193],
  [190, 172, 210],
  [168, 187, 163],
  [96, 124, 146]
];
const coat = (index: number): Rgb => COATS[index % COATS.length] ?? ORANGE;

/** The people in four rows, back to front, on a stage that is 390 wide. */
const PEOPLE = [
  { count: 10, width: 23 },
  { count: 8, width: 30 },
  { count: 6, width: 40 },
  { count: 5, width: 52 }
].flatMap(({ count, width }, row) =>
  Array.from({ length: count }, (_, index) => ({
    x: ((index + 0.5) / count - 0.5) * 408 + (row === 2 ? 34 : 0),
    width,
    row,
    phase: Math.abs(Math.sin(index * 7.3 + row * 3.1)),
    coat: coat(index * 3 + row * 5)
  }))
);
/** Nobody stands in front of the user. The order mixes the arrivals, and half of the people far away bring a loaf. */
const CROWD = PEOPLE.map((person, index) => ({
  ...person,
  near: person.row === 2 && Math.abs(person.x) < 175,
  order: ((index * 7) % PEOPLE.length) / PEOPLE.length,
  brings: index % 2 === 0 || index === 1
})).filter(({ near, x }) => !near || Math.abs(x) >= 24);

/** The shelves have three rows of six. The user's loaf is in the middle, and the others come in this order. */
const PLACES: readonly Point[] = [
  [1, 1],
  [1, 4],
  [2, 2],
  [0, 3],
  [2, 4],
  [0, 1],
  [1, 2],
  [2, 0],
  [0, 5],
  [1, 5],
  [2, 3],
  [0, 2],
  [1, 0],
  [2, 5],
  [0, 4],
  [2, 1],
  [0, 0]
];
const MY_PLACE: Point = [1, 3];

interface Stage extends Pen, StoryMoment {
  words: StoryWords;
  unit: number;
  /** The horizontal scale: people and shelves use the full width. */
  wide: number;
  cx: number;
  breath: number;
  me: { base: number; width: number; top: number };
  tile: { y: number; w: number; h: number };
  loafSize: number;
  shelf: (row: number) => number;
  place: (at: Point) => Point;
}

function stageOf(pen: Pen, moment: StoryMoment, words: StoryWords): Stage {
  const { w, h } = pen;
  const unit = clamp(Math.min((w / 390) * 1.2, h / 430), 0.3, 1.3);
  const wide = w / 390 > unit ? unit * 1.06 : w / 390;
  const cx = w / 2;
  const cell = 46 * wide;
  const low = h - 132 * unit;
  const shelf = (row: number) => low - (2 - row) * 41 * unit;
  const base = h - 24 * unit;
  return {
    ...pen,
    ...moment,
    words,
    unit,
    wide,
    cx,
    breath: moment.still ? 0 : moment.live,
    me: { base, width: 46 * unit, top: base - 46 * unit * 1.28 },
    tile: {
      y: moment.still ? h * 0.13 : Math.max(82, h * 0.245 - Math.max(0, 480 - h) * 0.2),
      w: 168 * unit,
      h: 42 * unit
    },
    loafSize: Math.min(38 * unit, cell * 0.86),
    shelf,
    place: ([row, column]) => [cx + (column - 2.5) * cell, shelf(row)]
  };
}

/** The way from the user to the destination, 0 to 1. */
function trail({ cx, me, tile, unit }: Stage, part: number): Point {
  return [cx - Math.sin(part * Math.PI) * 40 * unit, lerp(me.top - 6 * unit, tile.y + tile.h / 2 + 4 * unit, part)];
}

/** A head over round shoulders, with an edge in the colour of the stage. */
function drawPerson({ c, theme }: Pen, x: number, base: number, width: number, colour: Rgb) {
  const scale = width / 16;
  c.lineWidth = 2.4 * scale;
  c.strokeStyle = css(theme.fill);
  c.fillStyle = css(colour);
  c.beginPath();
  c.arc(x, base, 8 * scale, Math.PI, 0);
  c.closePath();
  c.stroke();
  c.fill();
  disc(c, x, base - 14.4 * scale, 5.6 * scale);
  c.stroke();
  c.fill();
}

/** A small uneven piece of crust. */
function drawCrumb({ c }: Pen, x: number, y: number, radius: number, seed: number, colour: Rgb) {
  if (radius <= 0.1) return;
  c.fillStyle = css(colour);
  c.beginPath();
  for (let corner = 0; corner < 6; corner++) {
    const angle = (corner / 6) * Math.PI * 2 + seed;
    const reach = radius * (0.78 + 0.34 * Math.abs(Math.sin(seed * 3.7 + corner * 2.1)));
    c.lineTo(x + Math.cos(angle) * reach, y + Math.sin(angle) * reach * 0.86);
  }
  c.closePath();
  c.fill();
}

function drawShelves({ c, w, h, theme, time, still, cx, wide, unit, shelf }: Stage) {
  const here = still && time > WAIT_AT ? 1 : easeInOut(span(time, WAIT_AT - 0.1, WAIT_AT + 0.55));
  if (here <= 0) return;
  const half = 3 * 46 * wide + 7 * unit;
  const left = cx - half + (1 - here) * (w / 2 + half + 20);
  const top = shelf(0) - 40 * unit;
  c.fillStyle = css(theme.shelf);
  [left, left + half * 2].forEach(x => roundRect(c, x - 2.5 * unit, top, 5 * unit, h - top + 9, 2.5 * unit));
  [0, 1, 2].forEach(row => roundRect(c, left, shelf(row), half * 2, 4 * unit, 2 * unit));
}

/** The crumbs of the normal bridge: one line from the user to the destination. */
function drawTrail(stage: Stage, sent: number) {
  const { time, still, unit } = stage;
  const swept = span(time, LOAF_AT + 0.1, LOAF_AT + 0.7);
  if (sent <= 0 || swept >= 1) return;
  for (let index = 0; index < 24; index++) {
    const part = (index + 0.6) / 24.5;
    if (part > sent) return;
    const [x, y] = trail(stage, part);
    const age = still ? 1 : clamp((sent - part) * 7, 0, 1);
    const left = 1 - clamp(swept * 2.2 - index / 20, 0, 1);
    drawCrumb(
      stage,
      x + Math.sin(index * 5.3) * 4.5 * unit,
      y - (1 - easeOut(age)) * 7 * unit + Math.cos(index * 2.9) * 2 * unit,
      (2.6 + 1.7 * Math.abs(Math.sin(index * 1.9))) * unit * left,
      index,
      index % 3 ? ORANGE : mix(ORANGE, DARK_CRUST, 0.25)
    );
  }
}

/** At the end the crumbs go to each loaf, so they do not show one person. */
function drawFan(stage: Stage, fan: number) {
  const { still, unit, cx, tile, loafSize, theme, breath, place } = stage;
  if (fan <= 0) return;
  for (let column = 0; column < 6; column++) {
    const [x, shelf] = place([0, column]);
    const fromX = cx + (x - cx) * 0.22;
    const fromY = tile.y + tile.h / 2 + 8 * unit;
    const toY = shelf - loafSize * 0.84;
    const count = Math.max(3, Math.round(Math.hypot(x - fromX, toY - fromY) / (11 * unit)));
    const shown = still ? 1 : clamp(fan * 1.9 - ((column * 5) % 6) * 0.16, 0, 1);
    const beat = still ? 1 : 0.72 + 0.28 * Math.sin(breath * 2.6 + column * 1.9);
    const colour = mix(theme.fill, mix(CRUST, DARK_CRUST, 0.25), beat);
    for (let index = 0; index <= count && index / count <= shown; index++) {
      const part = index / count;
      const wobble = Math.sin(index * 5 + column) * 1.6 * unit;
      const radius = (1.5 + 0.9 * Math.abs(Math.sin(index * 2.3 + column))) * unit;
      drawCrumb(stage, lerp(fromX, x, part) + wobble, lerp(fromY, toY, part), radius, index + column, colour);
    }
  }
}

/** The people, and the loaf that each of them brings. Returns the places of the loaves, for the eye. */
function drawPeople(stage: Stage): Point[] {
  const { theme, time, unit, wide, cx, h, me, breath, loafSize, place } = stage;
  const bases = [68, 47, 24, -5].map(up => h - up * unit);
  const people = CROWD.map(person => ({
    ...person,
    start: person.near
      ? 0.15 + Math.abs(person.x) / 900
      : WAIT_AT + 0.5 + (person.row === 3 ? 1.5 : 0) + person.order * 1.9,
    px: cx + person.x * wide,
    base: bases[person.row] ?? h,
    size: person.width * unit
  }));
  const faded = (1 - span(time, LOAF_AT + 1.4, LOAF_AT + 2)) * 0.55;
  const draw = (rows: (row: number) => boolean) =>
    people.forEach(({ row, start, px, base, size, phase, coat: colour }) => {
      if (!rows(row) || time <= start) return;
      const up = easeOutBack(span(time, start, start + 0.45));
      const y = base + (1 - up) * size - Math.sin(breath * 1.5 + phase * 9) * unit;
      drawPerson(stage, px, y, size, mix(colour, theme.fill, faded + (3 - row) * 0.1));
    });
  draw(row => row < 3);
  const arrival = easeOutBack(span(time, 0, 0.4));
  drawPerson(stage, cx, me.base + (1 - arrival) * me.width - Math.sin(breath * 1.6) * unit, me.width, ORANGE);
  draw(row => row === 3);

  const loaves: Point[] = [];
  people
    .filter(({ near, brings }) => near || brings)
    .slice(0, PLACES.length)
    .forEach(({ near, x, px, base, size, start }, index) => {
      const made = near ? LOAF_AT + 2.3 + Math.abs(x) / 500 : start + 0.35;
      if (time < made) return;
      const [toX, toY] = place(PLACES[index] ?? MY_PLACE);
      const leaves = near ? WAIT_AT + 0.45 + index * 0.06 : made + 0.1;
      const grown = easeOutBack(span(time, made, made + 0.4));
      const way = easeInOut(span(time, leaves, leaves + 1.15));
      const loafX = lerp(px, toX, way);
      const loafY = lerp(base - size * 1.28 - 7 * unit, toY, way) - Math.sin(way * Math.PI) * 26 * unit;
      loaves.push([loafX, loafY]);
      drawLoaf(stage, loafX, loafY, lerp((near ? 38 : 28) * unit, loafSize, way) * grown, {
        alpha: clamp(grown, 0, 1),
        squash: bump(span(time, leaves + 1.05, leaves + 1.35)),
        turn: Math.sin(way * Math.PI) * (px < toX ? 0.14 : -0.14)
      });
    });
  return loaves;
}

/** The normal bridge: an open loaf, so that everybody sees the coin. */
function drawOpenLoaf(stage: Stage, sent: number) {
  const { time, unit } = stage;
  if (time <= 0.65 || time >= 2.7) return;
  const size = easeOutBack(span(time, 0.65, 1.05)) * (1 - span(time, 2.42, 2.62));
  const [x, y] = trail(stage, sent);
  const shake = sent > 0 ? Math.sin(sent * 30) * 1.5 * unit : 0;
  drawLoaf(stage, x, y + shake + lerp(6, 14, sent) * unit, 46 * unit * size, {
    crust: ORANGE,
    paper: 0,
    coin: 1,
    turn: sent > 0 && sent < 1 ? Math.sin(sent * 24) * 0.08 : 0
  });
}

/** The private loaf: paper covers the coin, then the loaf goes to its place. Returns the point that the eye follows. */
function drawPrivateLoaf(stage: Stage): Point | undefined {
  const { time, unit, cx, me, tile, loafSize, place } = stage;
  if (time <= LOAF_AT + 0.5) return undefined;
  const [toX, toY] = place(MY_PLACE);
  const way = easeInOut(span(time, WAIT_AT + 0.3, WAIT_AT + 1.5));
  const x = lerp(cx, toX, way);
  const y = lerp(me.top - 14 * unit, toY, way) - Math.sin(way * Math.PI) * 14 * unit;
  const grown = easeOutBack(span(time, LOAF_AT + 0.5, LOAF_AT + 0.95));
  const width = lerp(66 * unit, loafSize, way) * grown;
  const closed = easeInOut(span(time, LOAF_AT + 1.75, LOAF_AT + 2.15));
  const opened =
    easeInOut(span(time, CROWD_AT + 0.3, CROWD_AT + 0.65)) *
    (1 - easeInOut(span(time, CROWD_AT + 1.15, CROWD_AT + 1.5)));
  const drop = span(time, LOAF_AT + 1.05, LOAF_AT + 1.55);
  drawLoaf(stage, x, y, width, {
    crust: mix(ORANGE, CRUST, span(time, WAIT_AT + 2.2, CROWD_AT - 0.5)),
    paper: Math.min(closed, 1 - opened),
    coin: drop >= 1 && time < CROWD_AT + 0.65 ? 0.76 : 0,
    squash: bump(span(time, LOAF_AT + 1.5, LOAF_AT + 1.8)) + bump(span(time, WAIT_AT + 1.42, WAIT_AT + 1.7))
  });
  if (drop < 1 && time > LOAF_AT + 0.8) {
    const faceY = y - (width / 48) * 16.5;
    const fallen = lerp(faceY - 62 * unit, faceY, drop * drop);
    const radius = lerp(13 * unit, (width / 48) * 7.2, drop);
    drawCoin(stage, x + (width / 48) * 7, fallen, radius, span(time, LOAF_AT + 0.8, LOAF_AT + 1));
  }
  const out = easeInOut(span(time, CROWD_AT + 0.65, CROWD_AT + 1.6));
  if (out > 0 && out < 1) {
    const coinX = lerp(x + (loafSize / 48) * 7, cx, out);
    drawCoin(stage, coinX, lerp(y - (loafSize / 48) * 16.5, tile.y, out), lerp(8, 13, out) * unit);
  }
  return out > 0 ? [cx, tile.y] : [x, y];
}

/** The destination, with the coin when the money is there. */
function drawDestination(stage: Stage) {
  const { c, theme, time, unit, cx, tile, words } = stage;
  if (time <= 0.35) return;
  const first = span(time, 2.4, 2.55) * (1 - span(time, 2.6, 3.1));
  const second = span(time, CROWD_AT + 1.5, CROWD_AT + 1.65) * (1 - span(time, CROWD_AT + 1.7, CROWD_AT + 2.2));
  const scale = easeOutBack(span(time, 0.35, 0.8)) * (1 + Math.max(first, second) * 0.08);
  c.save();
  c.translate(cx, tile.y);
  c.scale(scale, scale);
  c.fillStyle = css(theme.page);
  roundRect(c, -tile.w / 2, -tile.h / 2, tile.w, tile.h, tile.h / 2);
  const mark = 22 * unit;
  if (words.logo) c.drawImage(words.logo, -tile.w / 2 + 11 * unit, -mark / 2, mark, mark);
  c.fillStyle = css(theme.ink);
  write(stage, words.address, words.logo ? 13 * unit : 0, unit, { size: 15 * unit, weight: 800 });
  const paid =
    time < LOAF_AT
      ? span(time, 2.45, 2.6) * (1 - span(time, LOAF_AT - 0.3, LOAF_AT))
      : span(time, CROWD_AT + 1.55, CROWD_AT + 1.7);
  if (paid > 0) drawCoin(stage, tile.w / 2 - 2 * unit, -tile.h / 2 + 3 * unit, 12 * unit * easeOutBack(paid), paid);
  c.restore();
}

/** One day goes by while the shelves fill. */
function drawClock(stage: Stage, y: number) {
  const { c, theme, time, still, unit, cx, wide, words } = stage;
  const shown = span(time, WAIT_AT + 0.3, WAIT_AT + 0.6) * (1 - span(time, CROWD_AT + 0.2, CROWD_AT + 0.6));
  if (shown <= 0) return;
  const day = easeInOut(span(time, WAIT_AT + 0.5, CROWD_AT - 0.2));
  const angle = day * 4 * Math.PI - Math.PI / 2;
  const radius = 17 * unit;
  const x = cx - 132 * wide;
  c.save();
  c.globalAlpha = shown;
  c.fillStyle = css(theme.page);
  c.strokeStyle = css(theme.ink);
  c.lineWidth = 3.2 * unit;
  c.lineCap = 'round';
  disc(c, x, y, radius);
  c.fill();
  c.stroke();
  c.beginPath();
  c.moveTo(x, y);
  c.lineTo(x + Math.cos(angle) * radius * 0.56, y + Math.sin(angle) * radius * 0.56);
  c.stroke();
  c.fillStyle = css(theme.ink);
  if (!still) write(stage, words.hours(Math.round(day * 24)), x, y + 21 * unit, { size: 13 * unit, baseline: 'top' });
  c.restore();
}

function drawEyeball({ c, theme }: Pen, x: number, y: number, width: number, open: number, look: Point) {
  const lid = () => {
    const height = width * 0.7 * open;
    c.beginPath();
    c.moveTo(x - width / 2, y);
    c.quadraticCurveTo(x, y - height, x + width / 2, y);
    c.quadraticCurveTo(x, y + height, x - width / 2, y);
  };
  if (open > 0.06) {
    const far = Math.hypot(look[0] - x, look[1] - y) || 1;
    const pupilX = x + ((look[0] - x) / far) * width * 0.13;
    const pupilY = y + ((look[1] - y) / far) * width * 0.1;
    c.save();
    lid();
    c.fillStyle = '#ffffff';
    c.fill();
    c.clip();
    c.fillStyle = '#3f3f3f';
    disc(c, pupilX, pupilY, width * 0.2);
    c.fill();
    c.fillStyle = '#ffffff';
    disc(c, pupilX + width * 0.06, pupilY - width * 0.07, width * 0.055);
    c.fill();
    c.restore();
  }
  lid();
  c.strokeStyle = css(theme.ink);
  c.lineWidth = width * 0.065;
  c.lineJoin = 'round';
  c.lineCap = 'round';
  c.stroke();
}

/** Everybody watches. At the end the eye goes from loaf to loaf. */
function drawWatcher(stage: Stage, look: Point, fan: number) {
  const { c, h, theme, time, still, unit, cx, wide, tile, breath, words } = stage;
  const shown = span(time, 0.7, 1);
  if (shown <= 0) return;
  const high = h * (still ? 0.3 : 0.42);
  const y = still ? high : lerp(high, tile.y + 44 * unit, easeInOut(span(time, WAIT_AT - 0.1, WAIT_AT + 0.5)));
  const x = cx + 132 * wide;
  const blink = !still && breath % 3.1 < 0.13 ? 0.1 : 1;
  const tired = 1 - 0.45 * span(time, WAIT_AT + 0.4, WAIT_AT + 1) * (1 - span(time, CROWD_AT + 0.4, CROWD_AT + 0.8));
  c.save();
  c.globalAlpha = shown;
  drawEyeball(stage, x, y, 50 * unit, shown * blink * tired, look);
  c.fillStyle = css(theme.ink);
  if (!still) write(stage, words.everyone, x, y + 21 * unit, { size: 13 * unit, baseline: 'top' });
  c.globalAlpha = fan;
  const lift = 42 * unit + Math.sin(breath * 3) * 2 * unit;
  if (fan > 0) write(stage, '?', x + 21 * unit, y - lift, { size: 24 * unit, weight: 900, baseline: 'top' });
  c.restore();
}

export function drawStory(pen: Pen, moment: StoryMoment, words: StoryWords) {
  const stage = stageOf(pen, moment, words);
  const { c, theme, time, still, unit, cx, h, me, tile, breath } = stage;
  const sent = easeInOut(span(time, 1.1, 2.5));
  const fan = span(time, CROWD_AT + 1.7, CROWD_AT + 2.3);

  drawShelves(stage);
  drawTrail(stage, sent);
  drawFan(stage, fan);
  const loaves = drawPeople(stage);
  drawOpenLoaf(stage, sent);
  const mine = drawPrivateLoaf(stage);
  drawDestination(stage);
  drawClock(stage, tile.y + 44 * unit);

  // The eye follows the money. After the money arrived in the open, it goes up and down the crumbs.
  let look: Point = mine ?? [cx, h];
  if (time < LOAF_AT) look = trail(stage, sent < 1 ? sent : 0.5 + 0.5 * Math.cos(breath * 2.2));
  if (fan > 0) look = loaves[Math.floor(breath * 1.6) % Math.max(1, loaves.length)] ?? look;
  drawWatcher(stage, look, fan);

  const named = span(time, 0.3, 0.6) * (1 - span(time, WAIT_AT + 2.2, WAIT_AT + 2.8));
  if (named > 0 && !(still && time > WAIT_AT)) {
    c.save();
    c.globalAlpha = named;
    c.fillStyle = '#ffffff';
    write(stage, words.you, cx, me.base - me.width * 0.32 + 4 * unit, { size: 13 * unit, weight: 900 });
    c.restore();
  }
  c.fillStyle = css(theme.fill);
}
