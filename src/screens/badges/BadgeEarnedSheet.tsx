import React, { FC, useCallback, useEffect, useRef, useState } from 'react';

import { motion, useReducedMotion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { useOnboardingFinishing } from 'app/onboarding-finish';
import { useHideForegroundDappWhileOpen } from 'app/providers/DappBrowserProvider';
import { resolveRootView } from 'app/root-view';
import { Button, ButtonVariant } from 'components/ui/Button';
import { Pill } from 'components/ui/Pill';
import { easings } from 'lib/animation';
import { getIssuableBadges } from 'lib/badges/evidence';
import { markBadgesViewed } from 'lib/badges/progress';
import { BADGE_SEEN_STORAGE_KEY, readEarnedBadges, type BadgeId } from 'lib/badges/types';
import { useWalletBadges } from 'lib/badges/useWalletBadges';
import { useMidenContext } from 'lib/miden/front';
import { useStorage } from 'lib/miden/front/storage';
import { useBurnerShieldEnabled } from 'lib/remote-config/use-feature-availability';
import { onStorageCleared } from 'lib/storage-cleared';
import { useWalletStore } from 'lib/store';
import { Drawer, DrawerContent, DrawerDescription, DrawerTitle } from 'lib/ui/drawer';
import { cn } from 'lib/ui/util';
import { navigate, useLocation } from 'lib/woozie';
import { QUEST_BURST_PARTICLES, type BurstParticleSpec } from 'screens/rewards/QuestCelebration';

import { getBadgeCatalog, type BadgeDefinition } from './catalog';

const BADGES_PATH = '/me/badges';

/**
 * Badges closed since the app started. Module-wide, not per mount, so a remount cannot reopen a
 * sheet the user just closed while its seen write is still landing.
 */
const closedThisSession = new Set<BadgeId>();
onStorageCleared(() => {
  closedThisSession.clear();
});

/** Timeline, in seconds from the sheet opening: the sheet settles, the lock falls off, the colour comes in. */
const LOCK_OFF_AT = 0.45;
const UNLOCK_AT = 0.7;
const TEXT_AT = 0.9;

const PARTICLE_CLASS: Record<BurstParticleSpec['colorSlot'], { star: string; fill: string }> = {
  0: { star: 'text-accent-primary', fill: 'bg-accent-primary' },
  1: { star: 'text-positive-ink', fill: 'bg-status-positive' },
  2: { star: 'text-primary-orange-light', fill: 'bg-primary-orange-light' },
  3: { star: 'text-rewards-streak-ink', fill: 'bg-rewards-streak-ink' }
};

/** The quest celebration's star, gem and dot burst, centred on the medallion and spread wider to match its size. */
const Burst: FC = () => (
  <span aria-hidden="true" className="pointer-events-none absolute left-1/2 top-1/2">
    {QUEST_BURST_PARTICLES.map((p, idx) => {
      const dx = p.dx * 1.4;
      const dy = p.dy * 1.4;
      const motionProps = {
        initial: { opacity: 0, x: 0, y: 0, rotate: 0, scale: 0.35 },
        animate: {
          opacity: [0, 1, 1, 0],
          x: [0, dx * 0.42, dx],
          y: [0, dy * 0.42, dy],
          rotate: [0, p.rot * 0.4, p.rot],
          scale: [0.35, 1.08, 0.2]
        },
        transition: {
          duration: (p.durMs + 120) / 1000,
          times: [0, 0.2, 0.7, 1],
          ease: easings.easeOutCubic,
          delay: UNLOCK_AT + p.delayMs / 1000
        }
      };
      if (p.kind === 'star') {
        return (
          <motion.svg
            key={idx}
            viewBox="0 0 12 12"
            width={p.size + 2}
            height={p.size + 2}
            fill="currentColor"
            className={cn('absolute left-0 top-0', PARTICLE_CLASS[p.colorSlot].star)}
            style={{ marginLeft: -(p.size + 2) / 2, marginTop: -(p.size + 2) / 2 }}
            {...motionProps}
          >
            <path d="M6 0L7.55 4.45L12 6L7.55 7.55L6 12L4.45 7.55L0 6L4.45 4.45Z" />
          </motion.svg>
        );
      }
      return (
        <motion.span
          key={idx}
          className={cn(
            'absolute left-0 top-0',
            p.kind === 'gem' ? 'rounded-sm' : 'rounded-full',
            PARTICLE_CLASS[p.colorSlot].fill
          )}
          style={{
            marginLeft: -p.size / 2,
            marginTop: -p.size / 2,
            width: `${p.size}px`,
            height: `${p.kind === 'gem' ? Math.max(4, Math.round(p.size * 0.65)) : p.size}px`
          }}
          {...motionProps}
        />
      );
    })}
  </span>
);

/** The badge as it unlocks: greyed and locked, then the lock falls away, the art colours in and the burst plays. */
const UnlockingMedallion: FC<{ badge: BadgeDefinition }> = ({ badge }) => {
  const reduce = useReducedMotion();
  if (reduce) {
    return (
      <span className="relative mx-auto block size-33 rounded-full bg-accent-tint">
        {badge.art && <img src={badge.art} alt="" className="absolute inset-0 size-full rounded-full object-cover" />}
      </span>
    );
  }
  return (
    <motion.span
      className="relative mx-auto block size-33 rounded-full bg-accent-tint"
      initial={{ scale: 1 }}
      animate={{ scale: [1, 0.9, 1] }}
      transition={{ duration: 0.35, times: [0, 0.4, 1], ease: easings.easeOutCubic, delay: UNLOCK_AT - 0.05 }}
    >
      {badge.art ? (
        <motion.img
          src={badge.art}
          alt=""
          draggable={false}
          className="absolute inset-0 size-full rounded-full object-cover"
          initial={{ filter: 'grayscale(1) brightness(1.08) contrast(0.85)', opacity: 0.55 }}
          animate={{ filter: 'grayscale(0) brightness(1) contrast(1)', opacity: 1 }}
          transition={{ duration: 0.5, ease: 'easeOut', delay: UNLOCK_AT }}
        />
      ) : (
        <Icon name={badge.icon} className="absolute inset-0 m-auto size-12 text-accent-tint-ink" fill="none" />
      )}
      <motion.span
        aria-hidden="true"
        className="absolute -inset-1.5 rounded-full border-[3px] border-accent-primary"
        initial={{ opacity: 0, scale: 0.9 }}
        animate={{ opacity: [0.9, 0], scale: [0.9, 1.45] }}
        transition={{ duration: 0.7, ease: easings.easeOutCubic, delay: UNLOCK_AT + 0.08 }}
      />
      <motion.span
        aria-hidden="true"
        className="absolute -bottom-0.5 -right-0.5 flex size-8 items-center justify-center rounded-full bg-page text-muted shadow-[0_0_0_1px_var(--ds-hairline)]"
        initial={{ opacity: 1, x: 0, y: 0, rotate: 0, scale: 1 }}
        animate={{ opacity: [1, 1, 0], x: [0, 0, 22], y: [0, -5, 48], rotate: [0, -12, 70], scale: [1, 1.1, 0.6] }}
        transition={{ duration: 0.45, times: [0, 0.3, 1], ease: easings.easeOutCubic, delay: LOCK_OFF_AT }}
      >
        <Icon name={IconName.Lock} fill="currentColor" className="size-4" />
      </motion.span>
      <Burst />
    </motion.span>
  );
};

/**
 * Celebrates a badge the wallet has awarded but the user has not seen yet: a sheet with the badge
 * unlocking in it. Closing it, either way, marks the badge seen, which also clears the Me tab dot.
 * It stays away from My badges itself, where the collection already shows the new badge.
 */
export const BadgeEarnedSheet: FC = () => {
  const { t } = useTranslation();
  const reduce = useReducedMotion();
  const { pathname } = useLocation();
  const { locked, ready, hydrated } = useMidenContext();
  const finishingOnboarding = useOnboardingFinishing();
  const rotationGated = useWalletStore(s => Boolean(s.currentAccount?.requiresHotKeyRotation));
  const earned = useWalletBadges();
  const [seen] = useStorage<unknown>(BADGE_SEEN_STORAGE_KEY, null);
  const [showing, setShowing] = useState<BadgeDefinition | null>(null);
  const [open, setOpen] = useState(false);
  const mountedRef = useRef(true);
  const epochRef = useRef(0);
  const navPendingRef = useRef(false);
  const navTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearNavTimer = useCallback(() => {
    navPendingRef.current = false;
    if (navTimerRef.current !== null) {
      clearTimeout(navTimerRef.current);
      navTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const stopReset = onStorageCleared(() => {
      epochRef.current += 1;
      clearNavTimer();
      setOpen(false);
      setShowing(null);
    });
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      clearNavTimer();
      stopReset();
    };
  }, [clearNavTimer]);

  const walletOpen =
    resolveRootView({ locked, ready, hydrated, finishingOnboarding }) === 'app' &&
    !rotationGated &&
    pathname !== BADGES_PATH;

  // An absent seen set is a wallet from before badges were tracked: nothing in it is new.
  const burnerShieldEnabled = useBurnerShieldEnabled();
  const issuableBadges = getIssuableBadges(burnerShieldEnabled);
  const catalog = getBadgeCatalog(burnerShieldEnabled);
  const viewed = Array.isArray(seen) ? readEarnedBadges(seen) : null;
  const next = viewed
    ? catalog.find(
        badge =>
          earned.includes(badge.id) &&
          issuableBadges.includes(badge.id) &&
          !viewed.includes(badge.id) &&
          !closedThisSession.has(badge.id)
      )
    : undefined;

  useEffect(() => {
    if (!walletOpen) {
      clearNavTimer();
      if (open) setOpen(false);
      return;
    }
    if (open || !next || navPendingRef.current) return;
    setShowing(next);
    setOpen(true);
  }, [open, walletOpen, next, clearNavTimer]);

  useHideForegroundDappWhileOpen(open);

  const close = useCallback(
    (then?: () => void) => {
      if (!showing) return;
      closedThisSession.add(showing.id);
      clearNavTimer();
      if (then) navPendingRef.current = true;
      setOpen(false);
      const epoch = epochRef.current;
      const isCurrent = () => mountedRef.current && epochRef.current === epoch;
      void markBadgesViewed([showing.id], isCurrent).catch(error =>
        console.warn('[badges] could not mark badge viewed', error)
      );
      // The page opens once the sheet is on its way down, so the two never move against each other.
      if (then) {
        navTimerRef.current = setTimeout(() => {
          navTimerRef.current = null;
          if (isCurrent()) then();
        }, 120);
      }
    },
    [showing, clearNavTimer]
  );

  const rise = (delay: number) =>
    reduce
      ? {}
      : {
          initial: { opacity: 0, y: 8 },
          animate: { opacity: 1, y: 0 },
          transition: { duration: 0.4, ease: easings.easeOutCubic, delay }
        };

  return (
    <Drawer
      open={open}
      onOpenChange={nextOpen => {
        if (!nextOpen) close();
      }}
      screenKey="badge-earned"
    >
      <DrawerContent data-testid="badge-earned-sheet">
        {showing && (
          <div className="flex flex-col items-center px-4 pt-8 pb-4 text-center">
            <UnlockingMedallion key={showing.id} badge={showing} />
            <motion.span className="mt-5" {...rise(TEXT_AT)}>
              <Pill size="tag" tone="positive">
                {t('newBadge')}
              </Pill>
            </motion.span>
            <motion.div {...rise(TEXT_AT + 0.07)}>
              <DrawerTitle className="mt-2 text-center text-hero-value font-extrabold tracking-[-0.5px] text-ink">
                {t(showing.titleI18nKey)}
              </DrawerTitle>
            </motion.div>
            <motion.div {...rise(TEXT_AT + 0.14)}>
              <DrawerDescription className="mt-1 text-body font-semibold text-muted">
                {t(showing.descriptionI18nKey)}
              </DrawerDescription>
            </motion.div>
            <motion.div className="mt-6 flex w-full flex-col items-center gap-2.5" {...rise(TEXT_AT + 0.21)}>
              <Button
                variant={ButtonVariant.Primary}
                onClick={() => close(() => navigate(BADGES_PATH))}
                data-testid="badge-earned-view"
              >
                {t('viewMyBadges')}
              </Button>
              <Button variant={ButtonVariant.Secondary} onClick={() => close()} data-testid="badge-earned-done">
                {t('done')}
              </Button>
            </motion.div>
          </div>
        )}
      </DrawerContent>
    </Drawer>
  );
};
