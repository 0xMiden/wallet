import '../../../src/i18n';
import '../../../src/main.css';

import React, { useEffect, useState } from 'react';

import * as Dialog from '@radix-ui/react-dialog';
import { MotionConfig, motion } from 'framer-motion';
import { createRoot } from 'react-dom/client';
import { useTranslation } from 'react-i18next';

import { getVisualFixtureMode, seedPredictionsFixtureStore } from './fixture';
import { useHasUnreadActivity } from './stubs';
import AwaitFonts from '../../../src/app/a11y/AwaitFonts';
import { Icon, IconName } from '../../../src/app/icons/v2';
import {
  CommandFlowBackProvider,
  CommandWorkbenchSlotsProvider,
  FlowPresentationProvider,
  useCommandFlowBack,
  useCommandWorkbenchSlotsState
} from '../../../src/components/flow/FlowPresentation';
import { WorkbenchLayout } from '../../../src/components/flow/WorkbenchLayout';
import {
  BottomNav,
  type BottomNavItem,
  SegmentedActionBar,
  TabHeaderAction,
  TabRootHeader
} from '../../../src/components/ui';
import { HeaderRule } from '../../../src/components/ui/HeaderRule';
import { UnreadDot } from '../../../src/components/ui/UnreadDot';
import { useTabBarMotion } from '../../../src/lib/animation';
import type { AccountScope } from '../../../src/lib/miden-chain/account-scope';
import { CommandDock } from '../../../src/screens/command/CommandDock';
import { CommandHeader } from '../../../src/screens/command/CommandHeader';
import { PredictionsDeposit } from '../../../src/screens/predictions/PredictionsDeposit';
import { PredictionsEventDetail } from '../../../src/screens/predictions/PredictionsEventDetail';
import { PredictionsHistory } from '../../../src/screens/predictions/PredictionsHistory';
import { PredictionsHomeStrip } from '../../../src/screens/predictions/PredictionsHomeStrip';
import { PredictionsOnboarding } from '../../../src/screens/predictions/PredictionsOnboarding';
import { PredictionsOrderEntry } from '../../../src/screens/predictions/PredictionsOrderEntry';
import { PredictionsPositionDetail } from '../../../src/screens/predictions/PredictionsPositionDetail';
import { PredictionsRecovery } from '../../../src/screens/predictions/PredictionsRecovery';
import { PredictionsRoot } from '../../../src/screens/predictions/PredictionsRoot';
import { PredictionsWithdraw } from '../../../src/screens/predictions/PredictionsWithdraw';

const params = new URLSearchParams(window.location.search);
if (params.has('dark')) {
  document.documentElement.classList.add('dark');
}
const fixtureMode = getVisualFixtureMode();
seedPredictionsFixtureStore(fixtureMode);

function DesktopWorkbenchFrame({ defaultTitle, children }: { defaultTitle: string; children: React.ReactNode }) {
  const flowContext = useCommandFlowBack();
  const { owner, setFooterHost, setSummaryHost, slotContextValue } = useCommandWorkbenchSlotsState();
  const title = flowContext?.activeTitle ?? defaultTitle;
  return (
    <div className="flex h-full min-h-0 w-full items-center justify-center bg-app-bg p-6 text-ink">
      <div className="flex h-full max-h-[44rem] min-h-0 w-full max-w-[66rem] flex-col">
        <CommandWorkbenchSlotsProvider value={slotContextValue}>
          <WorkbenchLayout
            title={title}
            onBack={flowContext?.activeBack ?? (() => undefined)}
            summaryOutlet={owner?.summary ? setSummaryHost : undefined}
            footerOutlet={owner?.footer ? setFooterHost : undefined}
          >
            {children}
          </WorkbenchLayout>
        </CommandWorkbenchSlotsProvider>
      </div>
    </div>
  );
}

function OnboardingHarness() {
  const [open, setOpen] = useState(true);
  useEffect(() => {
    setOpen(true);
  }, []);
  return (
    <>
      <PredictionsEventDetail eventId={101} />
      <PredictionsOnboarding open={open} onOpenChange={setOpen} termsVersion="1" />
    </>
  );
}

function useNavItems(activeTab: string): BottomNavItem[] {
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
      id: 'perps',
      label: t('perps'),
      icon: <Icon name={IconName.Perps} className="w-6 h-6" />
    },
    {
      id: 'predictions',
      label: t('commandPredictions'),
      icon: <Icon name={IconName.Predictions} className="w-6 h-6" />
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

function NavFloatingFooter({ activeId }: { activeId: string }) {
  const items = useNavItems(activeId);
  const mobileSurface = params.get('surface') !== 'extension';
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-0 z-60 flex" data-tabbar-footer="true">
      <div className="pointer-events-none flex min-w-0 flex-1 items-end justify-center px-2.5 pb-2">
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

function NavHomeHarness() {
  const { t } = useTranslation();
  const [activeAction, setActiveAction] = useState('overview');
  const hasUnreadActivity = useHasUnreadActivity();
  const tabBarMotionTokens = useTabBarMotion();
  const mobileSurface = params.get('surface') !== 'extension';
  const actionItems = [
    {
      id: 'overview',
      label: t('home'),
      icon: <Icon name={IconName.Wallet} className="w-5 h-5 text-action-overview" />
    },
    { id: 'send', label: t('send'), icon: <Icon name={IconName.Send} className="w-5 h-5 text-action-send" /> },
    {
      id: 'receive',
      label: t('receive'),
      icon: <Icon name={IconName.Receive} className="w-5 h-5 text-action-receive" />
    },
    { id: 'earn', label: t('earn'), icon: <Icon name={IconName.Earn} className="w-5 h-5 text-action-earn" /> },
    { id: 'swap', label: t('swap'), icon: <Icon name={IconName.Convert} className="w-5 h-5 text-action-swap" /> }
  ];

  return (
    <div data-tab-layout="floating" className="relative flex h-full w-full flex-col overflow-hidden bg-app-bg text-ink">
      <div data-home-actions="true" className={`relative z-10 shrink-0 pb-2 ${mobileSurface ? 'bg-action-bar' : ''}`}>
        <div className="flex h-14 items-center gap-1.5 px-4 max-[359px]:gap-1 max-[359px]:px-2 min-[390px]:gap-2">
          <SegmentedActionBar
            items={actionItems}
            activeId={activeAction}
            onChange={setActiveAction}
            className="min-w-0 flex-1 px-0"
          />
          <motion.button
            type="button"
            data-testid="topbar-activity-button"
            aria-label={hasUnreadActivity ? `${t('activity')}, ${t('activityUnread')}` : t('activity')}
            onClick={() => undefined}
            {...tabBarMotionTokens.press}
            className="relative flex size-11 shrink-0 items-center justify-center rounded-full bg-fill text-ink ring-1 ring-inset ring-ink/[0.06] transition-colors hover:bg-fill-pressed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/30 dark:ring-pure-white/[0.08]"
          >
            <Icon name={IconName.Activity} size="md" />
            <UnreadDot
              unread={hasUnreadActivity}
              placement="badge"
              label={t('activityUnread')}
              data-testid="topbar-activity-unread"
              className={`top-0.5 right-0.5 ${mobileSurface ? 'ring-action-bar' : 'ring-app-bg'}`}
            />
          </motion.button>
        </div>
        <HeaderRule className="mx-4" />
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pt-2 pb-24">
        <div className="rounded-3xl bg-card-slate p-5 text-pure-white dark:bg-card-slate/50">
          <div className="text-caption opacity-80">Main Wallet · $1,250.00</div>
          <div className="mt-1 text-display font-bold tabular-nums">$1,382.00</div>
          <div className="mt-2 inline-flex rounded-full bg-pure-white/15 px-2.5 py-0.5 text-badge font-semibold">
            +$22.50 (+1.65%)
          </div>
        </div>
        <PredictionsHomeStrip />
        <div className="flex flex-col divide-y divide-hairline rounded-2xl border border-hairline bg-fill px-4">
          <div className="flex items-center justify-between py-3.5">
            <span className="text-row-title font-semibold text-ink">USDCx</span>
            <span className="text-value font-bold tabular-nums">$1,250.00</span>
          </div>
          <div className="flex items-center justify-between py-3.5">
            <span className="text-row-title font-semibold text-ink">MIDEN</span>
            <span className="text-value font-bold tabular-nums">$132.00</span>
          </div>
        </div>
      </div>

      <NavFloatingFooter activeId="home" />
    </div>
  );
}

function NavActivityHarness() {
  const { t } = useTranslation();
  const [searchOpen, setSearchOpen] = useState(params.has('searchOpen'));
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  return (
    <div data-testid="activity-page" className="flex h-full min-h-0 flex-col bg-app-bg text-ink">
      <TabRootHeader
        title={t('activity')}
        onBack={() => undefined}
        search={{ open: searchOpen, value: search, onChange: setSearch, placeholder: t('searchByNameOrSymbol') }}
        actions={
          <>
            <TabHeaderAction
              label={t('activitySearch')}
              icon={IconName.Search}
              active={searchOpen}
              onClick={() => setSearchOpen(o => !o)}
              data-testid="activity-search-toggle"
            />
            <TabHeaderAction
              label={t('activityViewOptions')}
              icon={IconName.List}
              onClick={() => undefined}
              data-testid="activity-view-button"
            />
          </>
        }
        filter={{
          items: [
            { id: 'all', label: t('all') },
            { id: 'pending', label: t('pending') },
            { id: 'transfer', label: t('transfer') },
            { id: 'swap', label: t('swap') }
          ],
          value: filter,
          onChange: setFilter,
          'aria-label': t('activityFilters')
        }}
      />
      <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-4 pt-3 pb-[calc(1rem+var(--wallet-control-safe-bottom,0px))]">
        {[
          { title: 'USDCx Deposit to HyperCore', sub: 'Today · Completed', amt: '+$100.00' },
          { title: 'Received 250 USDCx', sub: 'Yesterday · Claimed', amt: '+$250.00' },
          { title: 'Swap MIDEN -> USDCx', sub: 'Dec 6 · Settled', amt: '$45.00' }
        ].map(row => (
          <div
            key={row.title}
            className="flex items-center justify-between rounded-2xl border border-hairline bg-fill px-4 py-3"
          >
            <div className="min-w-0">
              <div className="truncate text-row-title font-semibold text-ink">{row.title}</div>
              <div className="text-caption text-muted">{row.sub}</div>
            </div>
            <span className="shrink-0 text-value font-bold text-ink tabular-nums">{row.amt}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function NavPredictionsTabHarness() {
  return (
    <div data-tab-layout="floating" className="relative flex h-full w-full flex-col overflow-hidden bg-app-bg text-ink">
      <FlowPresentationProvider value="compact">
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pt-3">
          <PredictionsRoot />
        </div>
      </FlowPresentationProvider>
      <NavFloatingFooter activeId="predictions" />
    </div>
  );
}

function NavExploreCleanHarness() {
  const { t } = useTranslation();
  const [chip, setChip] = useState('all');
  return (
    <div data-tab-layout="floating" className="relative flex h-full w-full flex-col overflow-hidden bg-app-bg text-ink">
      <TabRootHeader
        title={t('explore')}
        actions={<TabHeaderAction label={t('exploreSearch')} icon={IconName.Search} onClick={() => undefined} />}
        filter={{
          items: [
            { id: 'all', label: t('all') },
            { id: 'finance', label: t('categoryFinance') },
            { id: 'arcade', label: t('categoryArcade') },
            { id: 'others', label: t('categoryOthers') }
          ],
          value: chip,
          onChange: setChip,
          'aria-label': t('exploreCategoriesLabel')
        }}
      />
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pt-3 pb-24">
        <div className="rounded-2xl border border-hairline bg-fill p-4">
          <div className="text-row-title font-bold text-ink">MidenSwap</div>
          <div className="text-caption text-muted">Private AMM on Miden</div>
        </div>
        <div className="rounded-2xl border border-hairline bg-fill p-4">
          <div className="text-row-title font-bold text-ink">Port0</div>
          <div className="text-caption text-muted">Perpetual Liquidity</div>
        </div>
      </div>
      <NavFloatingFooter activeId="explore" />
    </div>
  );
}

function NavCommandDesktopHarness() {
  const scope: AccountScope = {
    accountId: 'mm1fixtureaccount',
    network: 'testnet',
    rpcUrl: 'https://rpc.testnet.miden.io'
  };
  return (
    <FlowPresentationProvider value="command">
      <Dialog.Root>
        <div className="relative flex h-full min-h-0 w-full flex-col bg-page text-ink">
          <CommandHeader scope={scope} />
          <main className="relative min-h-0 flex-1 overflow-y-auto p-8 pb-28">
            <div className="mx-auto flex max-w-4xl flex-col gap-4">
              <div className="text-title-section font-bold text-ink">Portfolio</div>
              <PredictionsHomeStrip />
            </div>
          </main>
          <CommandDock />
        </div>
      </Dialog.Root>
    </FlowPresentationProvider>
  );
}

function VisualApp() {
  const screen = params.get('screen') ?? 'root-mobile';
  const isDesktopScreen = screen === 'root-desktop' || screen === 'home-active-desktop';

  if (screen === 'nav-home') return <NavHomeHarness />;
  if (screen === 'nav-activity') return <NavActivityHarness />;
  if (screen === 'nav-predictions-tab') return <NavPredictionsTabHarness />;
  if (screen === 'nav-explore-clean') return <NavExploreCleanHarness />;
  if (screen === 'nav-command-desktop') return <NavCommandDesktopHarness />;

  if (screen === 'home-active-desktop') {
    return (
      <div className="flex h-full w-full flex-col justify-center bg-app-bg p-8 text-ink">
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-4 rounded-3xl border border-hairline bg-page p-6">
          <div className="text-title-section font-bold text-ink">Portfolio</div>
          <PredictionsHomeStrip />
        </div>
      </div>
    );
  }

  if (isDesktopScreen) {
    return (
      <FlowPresentationProvider value="command">
        <CommandFlowBackProvider>
          <DesktopWorkbenchFrame defaultTitle="Predictions">
            <PredictionsRoot />
          </DesktopWorkbenchFrame>
        </CommandFlowBackProvider>
      </FlowPresentationProvider>
    );
  }

  let body: React.ReactNode = (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pt-3">
      <PredictionsRoot />
    </div>
  );
  switch (screen) {
    case 'event-binary':
      body = <PredictionsEventDetail eventId={101} />;
      break;
    case 'event-scalar':
      body = <PredictionsEventDetail eventId={103} />;
      break;
    case 'onboarding':
      body = <OnboardingHarness />;
      break;
    case 'order-entry':
      body = <PredictionsOrderEntry outcomeId={101} />;
      break;
    case 'position-live':
      body = <PredictionsPositionDetail encoding={1010} />;
      break;
    case 'position-settled':
      body = <PredictionsPositionDetail encoding={1040} />;
      break;
    case 'deposit':
      body = <PredictionsDeposit />;
      break;
    case 'withdraw':
      body = <PredictionsWithdraw />;
      break;
    case 'history':
      body = <PredictionsHistory />;
      break;
    case 'recovery':
      body = <PredictionsRecovery />;
      break;
    default:
      body = (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pt-3">
          <PredictionsRoot />
        </div>
      );
  }

  return (
    <FlowPresentationProvider value="compact">
      <div className="flex h-full min-h-0 w-full flex-col bg-app-bg text-ink">{body}</div>
    </FlowPresentationProvider>
  );
}

createRoot(document.getElementById('root')!).render(
  <MotionConfig reducedMotion="always">
    <React.Suspense fallback={null}>
      <AwaitFonts name="Inter" weights={[400, 500, 600]} className="antialiased font-inter">
        <AwaitFonts name="Nunito" weights={[700, 800]}>
          <VisualApp />
        </AwaitFonts>
      </AwaitFonts>
    </React.Suspense>
  </MotionConfig>
);
