// The page: the shell with the tabs of the page, the notices and the sections of the features, in their order. The
// dialogs of the features are mounted once here, outside the tabs, so they open from every tab; a feature opens them
// through useDialogs().
//
// The tabs (the tab is in the URL hash, page-hash.ts):
// - Overview: "Needs attention", the summary and the chain cards. It sends no request of its own (it reads the
//   overview store), so it mounts only while it is open.
// - Transactions: the transaction list. It stays mounted while another tab is open, so its rows, its pages and its
//   chain choice stay; it sends no request while it is closed (use-transaction-list.ts).
// - Configuration: the gas mode, the low-gas email alerts, the controls of each chain, and the change log. It mounts
//   only while open; the change log reads only then (use-change-log.ts).
// On every tab: the notices of the page (session, stale data, a gas mode that takes the relay down) and the flow bars of
// a running rebalance (RebalanceSheet) and of a running gas bridge (BridgeSheet). While another tab is open, the
// Overview tab shows the count of the "Needs attention" lines.
import { AppShell } from '@/components/app-shell';
import { PageNav } from '@/components/page-nav';
import { FirstLoadFailure, PageNotices, SessionEndedState } from '@/components/page-notices';
import { Tabs, TabsContent } from '@/components/ui/tabs';
import { AlertsBell, AlertsCard, useSenderReturn } from '@/features/alerts';
import { AttentionSection, AttentionTabCount } from '@/features/attention';
import { BridgeSheet, useBridgeFlowTarget } from '@/features/bridge';
import { ChainsSection } from '@/features/chains';
import { ChangeLogCard } from '@/features/change-log';
import { ChainsConfigCard, GasModeCard, GasModeDialog, RpcSheet } from '@/features/configuration';
import { PauseDialog, TargetsSheet } from '@/features/controls';
import { RebalanceSheet, useRebalanceFlowTarget } from '@/features/rebalance';
import { SummarySection } from '@/features/summary';
import { TransactionsSection } from '@/features/transactions';
import { useOverviewState } from '@/lib/overview-store';
import { isPageTab } from '@/lib/page-hash';
import { openTab, useChainTarget, usePageLocation, type PageLocationState } from '@/lib/page-location';

/** The panels share the rhythm of the page column. */
const PANEL = 'flex flex-col gap-8 outline-none';

/**
 * Radix makes a tab panel a Tab stop (tabIndex 0). Each panel starts with controls of its own, so the extra stop only
 * adds a step with no visible focus: the panels take the focus from a script only.
 */
const PANEL_FOCUS = -1;

function OverviewPanel({ location, ready }: { location: PageLocationState; ready: boolean }) {
  const flow = useRebalanceFlowTarget();
  const bridgeFlow = useBridgeFlowTarget();
  const marked = useChainTarget(location, location.tab === 'overview', ready);
  return (
    <>
      <AttentionSection />
      <SummarySection />
      <ChainsSection flow={flow} bridgeFlow={bridgeFlow} markedChainId={marked} />
    </>
  );
}

function ConfigurationPanel({ location, ready }: { location: PageLocationState; ready: boolean }) {
  const marked = useChainTarget(location, location.tab === 'configuration', ready);
  return (
    <>
      <GasModeCard />
      <AlertsCard />
      <ChainsConfigCard marked={marked} />
      <ChangeLogCard />
    </>
  );
}

function Panels({ location }: { location: PageLocationState }) {
  const { phase, overview } = useOverviewState();
  // With no data on screen, one full state takes the place of the tabs.
  if (overview === null) {
    switch (phase) {
      case 'failed':
        return <FirstLoadFailure />;
      case 'session-ended':
        return <SessionEndedState />;
      default:
        break;
    }
  }
  const ready = overview !== null;
  return (
    <>
      <PageNotices onConfiguration={location.tab === 'configuration'} />
      <TabsContent value="overview" tabIndex={PANEL_FOCUS} className={PANEL}>
        <OverviewPanel location={location} ready={ready} />
      </TabsContent>
      <TabsContent
        value="transactions"
        forceMount
        tabIndex={PANEL_FOCUS}
        className={`${PANEL} data-[state=inactive]:hidden`}
      >
        <TransactionsSection
          active={location.tab === 'transactions'}
          linkChainId={location.tab === 'transactions' ? location.chainId : null}
        />
      </TabsContent>
      <TabsContent value="configuration" tabIndex={PANEL_FOCUS} className={PANEL}>
        <ConfigurationPanel location={location} ready={ready} />
      </TabsContent>
    </>
  );
}

/** The tab bar. It hides while no data is on screen and the page shows a full state. */
function Nav({ tab }: { tab: string }) {
  const { phase, overview } = useOverviewState();
  if (overview === null && (phase === 'failed' || phase === 'session-ended')) return null;
  return <PageNav badges={tab === 'overview' ? {} : { overview: <AttentionTabCount /> }} />;
}

export function App() {
  const location = usePageLocation();
  useSenderReturn();
  return (
    <Tabs
      value={location.tab}
      activationMode="manual"
      onValueChange={next => {
        if (isPageTab(next)) openTab(next);
      }}
      className="gap-0"
    >
      <AppShell nav={<Nav tab={location.tab} />} actions={<AlertsBell />}>
        <Panels location={location} />
        <RebalanceSheet />
        {/* Right after RebalanceSheet: the flow bar of the bridge then sits above the flow bar of the rebalance. */}
        <BridgeSheet />
        <TargetsSheet />
        <PauseDialog />
        <GasModeDialog />
        <RpcSheet />
      </AppShell>
    </Tabs>
  );
}
