import '../../../src/main.css';

import React, { useEffect, useState } from 'react';

import { MotionConfig } from 'framer-motion';
import { createRoot } from 'react-dom/client';
import { useTranslation } from 'react-i18next';

import { seedMarketsFixtureStores } from './fixture';
import { ACCOUNT_PUB, getVisualFixtureMode, SPOT_FAUCET_MIDEN, SPOT_FAUCET_SOL, useHasUnreadActivity } from './stubs';
import AwaitFonts from '../../../src/app/a11y/AwaitFonts';
import { Icon, IconName } from '../../../src/app/icons/v2';
import TokenDetail from '../../../src/app/pages/TokenDetail';
import { FlowPresentationProvider } from '../../../src/components/flow/FlowPresentation';
import { BottomNav, type BottomNavItem } from '../../../src/components/ui';
import i18n from '../../../src/i18n';
import type { MarketLensId } from '../../../src/lib/markets/types';
import type { AccountScope } from '../../../src/lib/miden-chain/account-scope';
import { CommandShell } from '../../../src/screens/command/CommandShell';
import { HomeWatchlistStrip } from '../../../src/screens/markets/HomeWatchlistStrip';
import { MarketsRoot } from '../../../src/screens/markets/MarketsRoot';
import { PerpsHomeStrip } from '../../../src/screens/perps/PerpsHomeStrip';
import { PerpsMarketDetail } from '../../../src/screens/perps/PerpsMarketDetail';
import { PerpsOrderEntry } from '../../../src/screens/perps/PerpsOrderEntry';
import { PerpsRoot } from '../../../src/screens/perps/PerpsRoot';
import { PredictionsEventDetail } from '../../../src/screens/predictions/PredictionsEventDetail';
import { PredictionsHomeStrip } from '../../../src/screens/predictions/PredictionsHomeStrip';
import { PredictionsOrderEntry } from '../../../src/screens/predictions/PredictionsOrderEntry';
import { PredictionsRoot } from '../../../src/screens/predictions/PredictionsRoot';
import { PredictionsWithdraw } from '../../../src/screens/predictions/PredictionsWithdraw';

const params = new URLSearchParams(window.location.search);
if (params.has('dark')) {
  document.documentElement.classList.add('dark');
}
if (params.get('i18n') === 'expanded') {
  i18n.addResourceBundle(
    'en',
    'translation',
    {
      marketsLensPulse: 'Pulse Overview',
      marketsVenueSpot: 'Spot Tokens',
      perps: 'Perpetuals',
      marketsVenuePredict: 'Predictions',
      marketsWatchlistTitle: 'Saved Watchlist',
      marketsTopMoversTitle: 'Market Top Movers',
      marketsSeeAll: 'View all'
    },
    true,
    true
  );
}
await seedMarketsFixtureStores(getVisualFixtureMode());

function parseLensParam(raw: string | null): MarketLensId {
  if (raw === 'spot' || raw === 'perps' || raw === 'predictions') return raw;
  return 'pulse';
}

function useMobileBottomNavItems(activeTab: string): BottomNavItem[] {
  const { t } = useTranslation();
  const hasUnreadActivity = useHasUnreadActivity();
  return [
    {
      id: 'home',
      label: t('home'),
      icon: <Icon name={IconName.Home} className="w-6 h-6" fill="currentColor" />,
      unread: hasUnreadActivity && activeTab !== 'home' ? { label: t('activityUnread') } : undefined
    },
    {
      id: 'markets',
      label: t('markets'),
      icon: <Icon name={IconName.Markets} className="w-6 h-6" />
    },
    {
      id: 'explore',
      label: t('explore'),
      icon: <Icon name={IconName.Explore} className="w-6 h-6" />
    },
    {
      id: 'me',
      label: t('profile'),
      icon: <Icon name={IconName.User} className="w-6 h-6" fill="currentColor" />
    }
  ];
}

function MobileBottomNavBar({ activeId }: { activeId: string }) {
  const items = useMobileBottomNavItems(activeId);
  const mobileSurface = params.get('surface') !== 'extension';
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-0 z-60 flex" data-tabbar-footer="true">
      <div className="pointer-events-none flex min-w-0 flex-1 items-end justify-center px-4 pb-2">
        <BottomNav
          items={items}
          activeId={activeId}
          presentation={mobileSurface ? 'expanded' : undefined}
          onChange={() => undefined}
          className="pointer-events-auto"
        />
      </div>
    </div>
  );
}

function MarketsMobileHarness({ initialLens }: { initialLens: MarketLensId }) {
  const surface = params.get('surface');
  const presentation = surface === 'extension' ? 'compact' : 'mobile';
  return (
    <div data-tab-layout="floating" className="relative flex h-full w-full flex-col overflow-hidden bg-app-bg text-ink">
      <FlowPresentationProvider value={presentation}>
        <MarketsRoot initialLens={initialLens} />
      </FlowPresentationProvider>
      <MobileBottomNavBar activeId="markets" />
    </div>
  );
}

function HomeMobileHarness() {
  const [hiddenState, setHiddenState] = useState(getVisualFixtureMode() === 'hidden-balances');
  useEffect(() => {
    setHiddenState(getVisualFixtureMode() === 'hidden-balances');
  }, []);

  return (
    <div data-tab-layout="floating" className="relative flex h-full w-full flex-col overflow-hidden bg-app-bg text-ink">
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pt-4 pb-24">
        <div className="rounded-3xl bg-card-slate p-5 text-pure-white dark:bg-card-slate/50">
          <div className="text-caption opacity-80">Main Wallet · Balance</div>
          <div className="mt-1 text-display font-extrabold tabular-nums">{hiddenState ? '••••••' : '$5,460.00'}</div>
          <div className="mt-2 inline-flex rounded-full bg-pure-white/15 px-2.5 py-0.5 text-badge font-semibold tabular-nums">
            {hiddenState ? '••••' : '+$218.50 (+4.17%)'}
          </div>
        </div>
        <HomeWatchlistStrip />
        <div className="grid grid-cols-1 gap-3">
          <PerpsHomeStrip />
          <PredictionsHomeStrip />
        </div>
      </div>
      <MobileBottomNavBar activeId="home" />
    </div>
  );
}

function DesktopCommandHarness({
  routeKind,
  initialLens
}: {
  routeKind: 'dashboard' | 'markets';
  initialLens: MarketLensId;
}) {
  const scope: AccountScope = {
    accountId: ACCOUNT_PUB,
    network: 'testnet',
    rpcUrl: 'https://rpc.testnet.miden.io'
  };
  if (routeKind === 'dashboard') {
    return (
      <CommandShell scope={scope} route={{ kind: 'dashboard' }}>
        {null}
      </CommandShell>
    );
  }
  return (
    <CommandShell scope={scope} route={{ kind: 'flow', action: 'markets' }}>
      <MarketsRoot initialLens={initialLens} />
    </CommandShell>
  );
}

function VisualApp() {
  const screen = params.get('screen') ?? 'markets-mobile';
  const lens = parseLensParam(params.get('lens'));

  if (screen === 'markets-desktop') {
    return <DesktopCommandHarness routeKind="markets" initialLens={lens} />;
  }
  if (screen === 'home-desktop') {
    return <DesktopCommandHarness routeKind="dashboard" initialLens={lens} />;
  }
  if (screen === 'home-mobile') {
    return (
      <FlowPresentationProvider value="mobile">
        <HomeMobileHarness />
      </FlowPresentationProvider>
    );
  }
  if (screen === 'perps-loading') {
    return (
      <FlowPresentationProvider value="mobile">
        <div className="flex h-full min-h-0 w-full flex-col overflow-y-auto bg-page pt-2 text-ink">
          <PerpsRoot />
        </div>
      </FlowPresentationProvider>
    );
  }
  if (screen === 'predictions-loading') {
    return (
      <FlowPresentationProvider value="mobile">
        <div className="flex h-full min-h-0 w-full flex-col overflow-y-auto bg-page pt-2 text-ink">
          <PredictionsRoot />
        </div>
      </FlowPresentationProvider>
    );
  }
  if (screen === 'detail-spot-zero') {
    return (
      <FlowPresentationProvider value="mobile">
        <div className="flex h-full min-h-0 w-full flex-col bg-page text-ink">
          <TokenDetail tokenId={SPOT_FAUCET_SOL} />
        </div>
      </FlowPresentationProvider>
    );
  }
  if (screen === 'detail-spot-held') {
    return (
      <FlowPresentationProvider value="mobile">
        <div className="flex h-full min-h-0 w-full flex-col bg-page text-ink">
          <TokenDetail tokenId={SPOT_FAUCET_MIDEN} />
        </div>
      </FlowPresentationProvider>
    );
  }
  if (screen === 'detail-perps') {
    return (
      <FlowPresentationProvider value="mobile">
        <div className="flex h-full min-h-0 w-full flex-col bg-page text-ink">
          <PerpsMarketDetail coin="BTC" />
        </div>
      </FlowPresentationProvider>
    );
  }
  if (screen === 'detail-predict') {
    return (
      <FlowPresentationProvider value="mobile">
        <div className="flex h-full min-h-0 w-full flex-col bg-page text-ink">
          <PredictionsEventDetail eventId={101} />
        </div>
      </FlowPresentationProvider>
    );
  }

  const previews = [
    { screen: 'preview-perps', content: <PerpsOrderEntry coin="BTC" /> },
    { screen: 'preview-predict', content: <PredictionsOrderEntry outcomeId={101} /> },
    { screen: 'preview-predict-withdraw', content: <PredictionsWithdraw /> }
  ];
  const preview = previews.find(entry => entry.screen === screen)?.content;
  if (preview) {
    return (
      <FlowPresentationProvider value="compact">
        <div className="flex h-full min-h-0 w-full flex-col bg-page text-ink">{preview}</div>
      </FlowPresentationProvider>
    );
  }

  return <MarketsMobileHarness initialLens={lens} />;
}

createRoot(document.getElementById('root')!).render(
  <MotionConfig reducedMotion="user">
    <React.Suspense fallback={null}>
      <AwaitFonts name="Inter" weights={[400, 500, 600]} className="antialiased font-inter">
        <AwaitFonts name="Nunito" weights={[700, 800]}>
          <VisualApp />
        </AwaitFonts>
      </AwaitFonts>
    </React.Suspense>
  </MotionConfig>
);
