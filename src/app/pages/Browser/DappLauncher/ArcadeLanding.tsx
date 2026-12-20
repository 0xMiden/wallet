import React, { useEffect, useId, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { Button } from 'components/ui/Button';
import { CardButton } from 'components/ui/Card';
import { DetailCard, DetailRow } from 'components/ui/DetailCard';
import { EmptyState } from 'components/ui/EmptyState';
import { Notice } from 'components/ui/Notice';
import { PromptCarousel } from 'components/ui/PromptCarousel';
import { SectionHeader } from 'components/ui/SectionHeader';
import { ARCADE_ACTIVITY_PATH, ARCADE_COINS_PATH, arcadeDiscovery } from 'lib/arcade';
import type { ExploreItem, ExploreView } from 'lib/dapp-browser';
import { Drawer, DrawerContent, DrawerDescription, DrawerFooter, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';
import { navigate } from 'lib/woozie';
import { ArcadeQuestStrip } from 'screens/rewards/ArcadeQuestStrip';

import { AppIcon, appTint, isRemoteIconUrl } from './AppIcon';
import { AppList } from './AppRow';

const GameCard: React.FC<{ item: ExploreItem; onOpen: (url: string) => void; onDetails: () => void }> = ({
  item,
  onOpen,
  onDetails
}) => {
  const { t } = useTranslation();
  const detailsTitleId = useId();
  const detailsNoteId = useId();
  const [iconBroken, setIconBroken] = useState(false);
  useEffect(() => {
    setIconBroken(false);
  }, [item.icon]);
  const showIcon = Boolean(item.icon) && !iconBroken;
  return (
    <div className="flex flex-col gap-4 pb-1.5" data-testid="arcade-featured-game">
      {/* The artwork is the button, as on Apple Games: tapping the card opens the game. */}
      <CardButton
        surface="chunky"
        padding="none"
        onClick={() => onOpen(item.url)}
        aria-label={`${t('arcadeOpenGame')}: ${item.name}`}
        className="relative block h-72 w-full overflow-hidden rounded-2xl"
        data-testid="arcade-open-game"
      >
        <span
          aria-hidden
          className="absolute inset-0"
          style={{ backgroundColor: item.brandColor ?? appTint(item.url) }}
        />
        {showIcon && item.icon && (
          <img
            src={item.icon}
            alt=""
            aria-hidden
            draggable={false}
            crossOrigin={isRemoteIconUrl(item.icon) ? 'anonymous' : undefined}
            referrerPolicy={isRemoteIconUrl(item.icon) ? 'no-referrer' : undefined}
            onError={() => setIconBroken(true)}
            className="pointer-events-none absolute -inset-1/3 h-[167%] w-[167%] max-w-none object-cover opacity-85 [filter:blur(40px)_saturate(1.5)]"
          />
        )}
        <span aria-hidden className="absolute inset-x-0 top-[34%] flex -translate-y-1/2 justify-center">
          {showIcon && item.icon ? (
            <img
              src={item.icon}
              alt=""
              draggable={false}
              crossOrigin={isRemoteIconUrl(item.icon) ? 'anonymous' : undefined}
              referrerPolicy={isRemoteIconUrl(item.icon) ? 'no-referrer' : undefined}
              onError={() => setIconBroken(true)}
              className="size-30 -rotate-6 rounded-[28px] object-cover shadow-[0_10px_24px_rgba(0,0,0,0.45)]"
            />
          ) : (
            <AppIcon url={item.url} name={item.name} size="hero" surface="fill" />
          )}
        </span>
        <span className="absolute inset-x-0 bottom-0 flex items-center gap-3 bg-pure-black/45 px-3.5 py-3 text-left [backdrop-filter:blur(24px)] [-webkit-backdrop-filter:blur(24px)]">
          <AppIcon url={item.url} name={item.name} icon={item.icon} surface="fill" />
          <span className="min-w-0">
            <span className="block truncate text-row-title font-extrabold text-pure-white">{item.name}</span>
            <span className="block truncate text-caption text-pure-white/75">{item.tagline}</span>
          </span>
        </span>
      </CardButton>
      <CardButton
        surface="chunky"
        padding="row"
        onClick={onDetails}
        aria-labelledby={detailsTitleId}
        aria-describedby={detailsNoteId}
        className="flex w-full items-center gap-3"
      >
        <span className="min-w-0 flex-1">
          <span id={detailsTitleId} className="block text-row-title font-extrabold text-ink">
            {t('arcadeDetails')}
          </span>
          <span id={detailsNoteId} className="block text-caption text-muted">
            {t('arcadePostingPolicy')}
          </span>
        </span>
        <Icon name={IconName.ChevronRight} size="sm" className="shrink-0 text-muted" fill="currentColor" />
      </CardButton>
    </div>
  );
};

export const ArcadeLanding: React.FC<{ catalog: ExploreView; pending: boolean; onOpen: (url: string) => void }> = ({
  catalog,
  pending,
  onOpen
}) => {
  const { t } = useTranslation();
  const { games, featured } = arcadeDiscovery(catalog);
  const [detailsId, setDetailsId] = useState<string | null>(null);
  // Resolve against current data: a network change or delisting cannot leave an old game launchable.
  const details = games.find(game => game.id === detailsId);
  const openGame = (url: string) => {
    setDetailsId(null);
    onOpen(url);
  };
  return (
    <div className="flex flex-col gap-5 px-4" data-testid="arcade-landing">
      {featured.length > 0 && (
        <section aria-label={t('arcadeFeatured')} data-testid="arcade-featured">
          <SectionHeader size="xl" className="px-0 pb-3 **:font-black">
            {t('arcadeFeatured')}
          </SectionHeader>
          <PromptCarousel>
            {featured.map(item => (
              <GameCard key={item.id} item={item} onOpen={openGame} onDetails={() => setDetailsId(item.id)} />
            ))}
          </PromptCarousel>
        </section>
      )}
      <nav aria-label={t('arcadeQuickActions')} className="flex gap-3 pb-1.5" data-testid="arcade-quick-actions">
        {[
          { icon: IconName.Coins, label: t('arcadeCoinsShort'), path: ARCADE_COINS_PATH },
          { icon: IconName.Activity, label: t('arcadeActivityShort'), path: ARCADE_ACTIVITY_PATH }
        ].map(action => (
          <CardButton
            key={action.path}
            surface="chunky"
            padding="none"
            onClick={() => navigate(action.path)}
            className="flex h-13 min-w-0 flex-1 items-center justify-center gap-2 rounded-full"
          >
            <Icon name={action.icon} size="sm" className="shrink-0 text-accent-tint-ink" />
            <span className="truncate text-row-title font-extrabold text-ink">{action.label}</span>
          </CardButton>
        ))}
      </nav>
      <section aria-label={t('arcadeGamesToTry')} data-testid="arcade-game-list">
        <SectionHeader size="xl" className="px-0 pb-3 **:font-black">
          {t('arcadeGamesToTry')}
        </SectionHeader>
        {pending ? (
          <p role="status" className="text-body-sm text-muted">
            {t('loading')}
          </p>
        ) : games.length > 0 ? (
          <AppList items={games} onOpen={url => setDetailsId(games.find(game => game.url === url)?.id ?? null)} />
        ) : (
          <EmptyState icon={IconName.Rocket} title={t('arcadeNoGames')} description={t('arcadeNoGamesDescription')} />
        )}
      </section>
      <ArcadeQuestStrip />
      <Drawer
        open={Boolean(details)}
        onOpenChange={open => {
          if (!open) setDetailsId(null);
        }}
        screenKey="arcade-game"
      >
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>{details?.name}</DrawerTitle>
          </DrawerHeader>
          <DrawerDescription>{details?.tagline}</DrawerDescription>
          {details && (
            <div className="flex flex-col gap-3 px-4 pb-4">
              <Notice variant="inline">{t('arcadePostingPolicy')}</Notice>
              <DetailCard>
                <DetailRow label={t('website')}>{new URL(details.url).hostname}</DetailRow>
              </DetailCard>
              <Notice variant="inline" icon={<Icon name={IconName.ShieldCheck} size="sm" fill="currentColor" />}>
                {t('arcadeOpeningNotice')}
              </Notice>
            </div>
          )}
          <DrawerFooter>
            <Button
              className="mx-auto"
              onClick={() => {
                if (details) openGame(details.url);
              }}
            >
              {t('arcadeOpenGame')}
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    </div>
  );
};
