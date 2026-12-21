import React from 'react';

import { motion, useReducedMotion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { Icon, IconName } from 'app/icons/v2';
import { Card } from 'components/ui/Card';
import { Notice } from 'components/ui/Notice';
import { Pill } from 'components/ui/Pill';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import type { BadgeId } from 'lib/badges/types';
import { useBadgeBackfill } from 'lib/badges/useBadgeBackfill';
import { useMarkWalletBadgesViewed, useWalletBadges } from 'lib/badges/useWalletBadges';
import { isSwapEnabled } from 'lib/feature-flags';
import { useNetwork } from 'lib/miden/front';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/constants';
import { hapticLight } from 'lib/mobile/haptics';
import { useBurnerShieldEnabled } from 'lib/remote-config/use-feature-availability';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';
import { BadgeMedallion } from 'screens/badges/BadgeMedallion';
import { getBadgeCatalog, type BadgeDefinition } from 'screens/badges/catalog';

// Where an unearned badge's tap takes you: the page whose action earns it.
const BADGE_ACTION_PATHS: Partial<Record<BadgeId, string>> = {
  'first-send': '/send',
  'first-deposit': '/bridge/deposit',
  'first-swap': '/swap'
};

const isBadgeAvailable = (badge: BadgeDefinition): boolean =>
  badge.available && (badge.id !== 'first-swap' || isSwapEnabled());

const BadgeCard: React.FC<{ badge: BadgeDefinition; earned: boolean }> = ({ badge, earned }) => {
  const { t } = useTranslation();
  const reduceMotion = useReducedMotion();
  const [spins, setSpins] = React.useState(0);
  const available = isBadgeAvailable(badge);
  const actionPath = !earned && available ? BADGE_ACTION_PATHS[badge.id] : undefined;
  const content = (
    <>
      {/* An earned badge spins a full turn on each tap, like flipping a coin. */}
      <span className="[perspective:600px]">
        <motion.span
          className="block"
          animate={{ rotateY: spins * 360 }}
          transition={reduceMotion ? { duration: 0 } : { duration: 0.9, ease: [0.22, 1, 0.36, 1] }}
        >
          <BadgeMedallion badge={badge} earned={earned} available={available} />
        </motion.span>
      </span>
      <h3 className="mt-4 text-row-title font-extrabold text-ink">{t(badge.titleI18nKey)}</h3>
      {/* Two lines at most: the card's full width is enough for every description. */}
      <p className="mt-1 line-clamp-2 text-caption-heading font-bold text-muted">{t(badge.descriptionI18nKey)}</p>
      <span className="mt-1.5 flex">
        <Pill size="xs" tone={earned ? 'positive' : available ? 'negative' : 'inactive'}>
          {t(earned ? 'badgeEarned' : available ? 'locked' : 'badgesStatComingSoon')}
        </Pill>
      </span>
    </>
  );
  const cardClass = 'flex h-full w-full min-w-0 flex-col items-center py-3 text-center';
  return (
    <article className="h-full min-w-0" data-testid={`badge-card-${badge.id}`}>
      {earned ? (
        <button
          type="button"
          className={cn(cardClass, 'rounded-2xl outline-none focus-visible:ring-2 focus-visible:ring-accent-primary')}
          onClick={() => {
            hapticLight();
            setSpins(count => count + 1);
          }}
          data-testid={`badge-spin-${badge.id}`}
        >
          {content}
        </button>
      ) : actionPath ? (
        <button
          type="button"
          className={cn(
            cardClass,
            'rounded-2xl outline-none transition-transform active:scale-[0.97] focus-visible:ring-2 focus-visible:ring-accent-primary'
          )}
          onClick={() => {
            hapticLight();
            navigate(actionPath);
          }}
          data-testid={`badge-action-${badge.id}`}
        >
          {content}
        </button>
      ) : (
        <div className={cardClass}>{content}</div>
      )}
    </article>
  );
};

const BadgeStat: React.FC<{
  icon: React.ReactNode;
  value: number;
  label: string;
  live?: boolean;
  'data-testid'?: string;
}> = ({ icon, value, label, live, 'data-testid': dataTestId }) => (
  <Card surface="fill" padding="row" className="min-w-0 bg-action-bar px-3 text-center" data-testid={dataTestId}>
    <span
      className="block text-hero-name text-ink"
      role={live ? 'status' : undefined}
      aria-live={live ? 'polite' : undefined}
    >
      {value}
    </span>
    <span className="mt-0.5 flex min-w-0 items-center justify-center gap-1">
      {icon}
      <span className="truncate text-caption-heading text-muted">{label}</span>
    </span>
  </Card>
);

export interface BadgesGridContentProps {
  showMainnetNotice?: boolean;
}

export const BadgesGridContent: React.FC<BadgesGridContentProps> = ({ showMainnetNotice = true }) => {
  const { t } = useTranslation();
  const network = useNetwork();
  const burnerShieldEnabled = useBurnerShieldEnabled();
  const catalog = React.useMemo(() => getBadgeCatalog(burnerShieldEnabled), [burnerShieldEnabled]);
  const rawEarned = useWalletBadges();
  const earned = React.useMemo(
    () => (burnerShieldEnabled ? rawEarned : rawEarned.filter(id => id !== 'miniapp-explorer')),
    [burnerShieldEnabled, rawEarned]
  );
  useBadgeBackfill(network.id);
  useMarkWalletBadgesViewed(earned);
  const isMainnet = network.id === MIDEN_NETWORK_NAME.MAINNET;
  const unearned = catalog.filter(badge => !earned.includes(badge.id));
  const lockedCount = unearned.filter(isBadgeAvailable).length;
  const comingSoonCount = unearned.length - lockedCount;

  return (
    <>
      {/* Earned, earnable and not-yet-available, as three tiles: the counts tell the honest story of the set. */}
      <div className="grid grid-cols-3 gap-2 pt-3" data-testid="badges-stats">
        <BadgeStat
          icon={<Icon name={IconName.ProfileBadge} size="xs" className="shrink-0 text-accent-tint-ink" />}
          value={earned.length}
          label={t('badgesStatEarned')}
          live
          data-testid="badges-stat-earned"
        />
        <BadgeStat
          icon={<Icon name={IconName.Lock} size="xs" className="shrink-0 text-muted [&_path]:fill-current" />}
          value={lockedCount}
          label={t('badgesStatLocked')}
          data-testid="badges-stat-locked"
        />
        <BadgeStat
          icon={<Icon name={IconName.Time} size="xs" className="shrink-0 text-muted [&_path]:fill-current" />}
          value={comingSoonCount}
          label={t('badgesStatSoon')}
          data-testid="badges-stat-coming-soon"
        />
      </div>

      <section className="-mt-3">
        <div className="grid grid-cols-2 gap-3" role="list" aria-label={t('badgeCollection')}>
          {catalog.map(badge => (
            <div key={badge.id} role="listitem" className="min-w-0">
              <BadgeCard badge={badge} earned={earned.includes(badge.id)} />
            </div>
          ))}
        </div>
      </section>

      {showMainnetNotice && !isMainnet && (
        <Notice
          variant="inline"
          icon={<Icon name={IconName.Lock} className="[&_path]:fill-current" />}
          data-testid="badges-mainnet-notice"
        >
          <span className="text-caption-heading">{t('badgesMainnetNoticeDescription')}</span>
        </Notice>
      )}
    </>
  );
};

const MyBadges: React.FC = () => {
  const { t } = useTranslation();
  const back = useBackWithFallback('/me');

  return (
    <SubPageLayout title={t('myBadges')} onBack={back} focusTitleOnMount data-testid="my-badges-page">
      <BadgesGridContent />
    </SubPageLayout>
  );
};

export default MyBadges;
