import React, { useEffect, useRef, useState } from 'react';

import { motion, type MotionValue, useMotionValue, useReducedMotion, useTransform } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { Button, ButtonVariant } from 'components/Button';
import { FlowFooter } from 'components/flow/FlowFooter';
import { durations, easings, useMotion } from 'lib/animation';
import { hapticLight } from 'lib/mobile/haptics';

import { clamp } from './bread';
import { drawStory, SCENE_CUTS, sceneAt, STILL_TIMES, STORY_END, type StoryWords } from './story-scene';
import { useBreadCanvas } from './useBreadCanvas';
import { hoursText } from './words';

export interface PrivateBridgeStoryProps {
  /** The destination in the picture, already short. */
  address: string;
  /** The image of the destination network. */
  networkLogoUrl?: string;
  /** Skip, or the last button. The caller opens the wait step and records that the user saw the story. */
  onDone: () => void;
}

const LAST_SCENE = 3;
const barClass = 'h-1 flex-1 overflow-hidden rounded-full bg-fill-pressed';
const topButtonClass =
  'flex h-11 min-w-11 items-center justify-center rounded-full px-3 text-cta-sm text-ink outline-none active:bg-fill-pressed focus-visible:ring-2 focus-visible:ring-accent-primary';
const tapZoneClass = 'outline-none focus-visible:ring-2 focus-visible:ring-accent-primary focus-visible:ring-inset';

function useScenes() {
  const { t } = useTranslation();
  return [
    { title: t('privateBridgeStoryCrumbsTitle'), body: t('privateBridgeStoryCrumbsBody') },
    { title: t('privateBridgeStoryLoafTitle'), body: t('privateBridgeStoryLoafBody') },
    { title: t('privateBridgeStoryRackTitle'), body: t('privateBridgeStoryRackBody') },
    { title: t('privateBridgeStoryCrowdTitle'), body: t('privateBridgeStoryCrowdBody') }
  ];
}

function useStoryWords(address: string, logoUrl: string | undefined): StoryWords {
  const { t } = useTranslation();
  const [logo, setLogo] = useState<HTMLImageElement>();
  useEffect(() => {
    if (!logoUrl) return undefined;
    const image = new Image();
    image.onload = () => setLogo(image);
    image.src = logoUrl;
    return () => {
      image.onload = null;
    };
  }, [logoUrl]);
  return {
    you: t('you'),
    everyone: t('privateBridgeEveryone'),
    hours: count => hoursText(t, count),
    address,
    logo: logoUrl ? logo : undefined
  };
}

/**
 * How a private bridge works, in four scenes of bread: crumbs, a loaf, a rack that fills, and the crowd. It takes about
 * 17 seconds. With reduced motion, the four scenes are still pictures on one page.
 */
export const PrivateBridgeStory: React.FC<PrivateBridgeStoryProps> = ({ address, networkLogoUrl, onDone }) => {
  const { t } = useTranslation();
  const reduce = useReducedMotion();
  const words = useStoryWords(address, networkLogoUrl);
  return (
    <section
      aria-label={t('privateBridgeStoryLabel')}
      data-testid="private-bridge-story"
      className="flex h-full min-h-0 flex-1 flex-col bg-page"
    >
      {reduce ? <StillStory words={words} onDone={onDone} /> : <MovingStory words={words} onDone={onDone} />}
    </section>
  );
};

interface StoryViewProps {
  words: StoryWords;
  onDone: () => void;
}

const MovingStory: React.FC<StoryViewProps> = ({ words, onDone }) => {
  const { t } = useTranslation();
  const scenes = useScenes();
  const time = useMotionValue(0);
  const live = useRef(0);
  const [scene, setScene] = useState(0);
  const [playing, setPlaying] = useState(true);
  const last = scene === LAST_SCENE;

  const { canvasRef } = useBreadCanvas((pen, seconds) => {
    live.current += seconds;
    if (playing) time.set(Math.min(STORY_END, time.get() + seconds));
    const now = sceneAt(time.get());
    if (now !== scene) setScene(now);
    drawStory(pen, { time: time.get(), live: live.current, still: false }, words);
    return true;
  });

  const goTo = (next: number) => {
    const target = clamp(next, 0, LAST_SCENE);
    time.set(SCENE_CUTS[target] ?? 0);
    setScene(target);
    setPlaying(true);
  };
  const forward = () => {
    if (last) time.set(STORY_END);
    else goTo(scene + 1);
  };
  const back = () => {
    const started = SCENE_CUTS[scene] ?? 0;
    // A tap at the start of a scene goes to the scene before it. Later, it starts the scene again.
    goTo(time.get() - started > 0.8 ? scene : scene - 1);
  };
  const togglePlaying = () => {
    if (time.get() >= STORY_END) goTo(0);
    else setPlaying(!playing);
  };
  const tap = (action: () => void) => () => {
    hapticLight();
    action();
  };

  return (
    <>
      <div className="relative flex min-h-0 flex-1 flex-col bg-fill">
        <canvas
          ref={canvasRef}
          aria-hidden="true"
          data-testid="private-bridge-story-canvas"
          className="absolute inset-0 h-full w-full font-heading"
        />
        <div aria-hidden="true" className="relative flex gap-1.5 px-4 pt-2.5">
          {scenes.map(({ title }, index) => (
            <SceneBar key={title} time={time} index={index} />
          ))}
        </div>
        <div className="relative flex items-center justify-between px-1 pt-1.5">
          <button
            type="button"
            className={topButtonClass}
            aria-label={playing ? t('privateBridgeStoryPause') : t('privateBridgeStoryPlay')}
            onClick={tap(togglePlaying)}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true" className="h-5 w-5 fill-current">
              {playing ? (
                <path d="M7 4h1a2 2 0 0 1 2 2v12a2 2 0 0 1-4 0V6a2 2 0 0 1 1-2Zm9 0h1a2 2 0 0 1 2 2v12a2 2 0 0 1-4 0V6a2 2 0 0 1 1-2Z" />
              ) : (
                <path d="M7 4.8v14.4c0 .9 1 1.5 1.8 1l11-7.2c.7-.5.7-1.500 0-2l-11-7.200C8 3.300 7 3.900 7 4.800Z" />
              )}
            </svg>
          </button>
          {!last && (
            <button type="button" className={topButtonClass} onClick={tap(onDone)} data-testid="private-bridge-skip">
              {t('skip')}
            </button>
          )}
        </div>
        <div className="relative flex min-h-0 flex-1">
          <button
            type="button"
            aria-label={t('privateBridgeStoryPrevious')}
            onClick={tap(back)}
            className={`w-2/5 ${tapZoneClass}`}
          />
          <button
            type="button"
            aria-label={t('privateBridgeStoryNext')}
            onClick={tap(forward)}
            className={`flex-1 ${tapZoneClass}`}
          />
        </div>
      </div>
      {/* The captions share one grid cell, so the longest one sets the height and nothing moves between scenes. */}
      <div
        aria-live="polite"
        className="grid shrink-0 px-4 pt-3 [@media(min-height:700px)]:pt-5 [@media(min-height:700px)]:pb-3"
      >
        {scenes.map((caption, index) => (
          <Caption key={caption.title} {...caption} shown={index === scene} />
        ))}
      </div>
      <FlowFooter className="px-4">
        <Button
          title={last ? t('privateBridgeChooseWait') : t('next')}
          variant={last ? ButtonVariant.Primary : ButtonVariant.Secondary}
          accent="send"
          onClick={last ? onDone : forward}
          className="w-full max-w-none"
          data-testid="private-bridge-story-next"
        />
      </FlowFooter>
    </>
  );
};

const SceneBar: React.FC<{ time: MotionValue<number>; index: number }> = ({ time, index }) => {
  const scaleX = useTransform(time, [SCENE_CUTS[index] ?? 0, SCENE_CUTS[index + 1] ?? STORY_END], [0, 1]);
  return (
    <span className={barClass}>
      <motion.span className="block h-full origin-left rounded-full bg-ink" style={{ scaleX }} />
    </span>
  );
};

const Caption: React.FC<{ title: string; body: string; shown: boolean }> = ({ title, body, shown }) => (
  <motion.div
    aria-hidden={!shown}
    className="[grid-area:1/1]"
    initial={false}
    animate={shown ? { opacity: 1, y: 0 } : { opacity: 0, y: 8 }}
    transition={useMotion({ duration: durations.normal, ease: easings.easeOutCubic })}
  >
    <h2 className="text-hero-name text-ink">{title}</h2>
    <p className="mt-1.5 text-body text-pretty text-muted">{body}</p>
  </motion.div>
);

const StillStory: React.FC<StoryViewProps> = ({ words, onDone }) => {
  const { t } = useTranslation();
  return (
    <>
      <div className="no-scrollbar flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pt-4">
        {useScenes().map(({ title, body }, index) => (
          <figure key={title} className="grid shrink-0 grid-cols-[140px_1fr] items-center gap-4">
            <StillScene time={STILL_TIMES[index] ?? STORY_END} words={words} />
            <figcaption>
              <h2 className="text-title-section text-balance text-ink">{title}</h2>
              <p className="mt-1 text-body-sm text-muted">{body}</p>
            </figcaption>
          </figure>
        ))}
      </div>
      <FlowFooter className="px-4">
        <Button
          title={t('privateBridgeChooseWait')}
          variant={ButtonVariant.Primary}
          accent="send"
          onClick={onDone}
          className="w-full max-w-none"
          data-testid="private-bridge-story-next"
        />
      </FlowFooter>
    </>
  );
};

const StillScene: React.FC<{ time: number; words: StoryWords }> = ({ time, words }) => {
  const { canvasRef, wake } = useBreadCanvas(pen => {
    drawStory(pen, { time, live: 1.2, still: true }, words);
    return false;
  });
  useEffect(wake, [wake, words.logo]);
  return <canvas ref={canvasRef} aria-hidden="true" className="h-[140px] w-[140px] rounded-2xl bg-fill font-heading" />;
};
