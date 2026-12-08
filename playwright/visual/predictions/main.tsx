import '../../../src/i18n';
import '../../../src/main.css';

import React, { useEffect, useState } from 'react';

import { MotionConfig } from 'framer-motion';
import { createRoot } from 'react-dom/client';

import { getVisualFixtureMode, seedPredictionsFixtureStore } from './fixture';
import AwaitFonts from '../../../src/app/a11y/AwaitFonts';
import {
  CommandFlowBackProvider,
  CommandWorkbenchSlotsProvider,
  FlowPresentationProvider,
  useCommandFlowBack,
  useCommandWorkbenchSlotsState
} from '../../../src/components/flow/FlowPresentation';
import { WorkbenchLayout } from '../../../src/components/flow/WorkbenchLayout';
import { PredictionsDeposit } from '../../../src/screens/predictions/PredictionsDeposit';
import { PredictionsEventDetail } from '../../../src/screens/predictions/PredictionsEventDetail';
import { PredictionsExploreCard } from '../../../src/screens/predictions/PredictionsExploreCard';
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

function VisualApp() {
  const screen = params.get('screen') ?? 'root-mobile';
  const isDesktopScreen =
    screen === 'root-desktop' || screen === 'home-discovery-desktop' || screen === 'home-active-desktop';

  if (screen === 'home-discovery-desktop') {
    return (
      <div className="flex h-full w-full flex-col justify-center bg-app-bg p-8 text-ink">
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-4 rounded-3xl border border-hairline bg-page p-6">
          <div className="text-title-section font-bold text-ink">Assets</div>
          <div className="rounded-2xl border border-hairline bg-fill p-4 text-body-sm text-muted">
            Miden Balance · $1,250.00
          </div>
          <PredictionsHomeStrip variant="discovery" />
        </div>
      </div>
    );
  }

  if (screen === 'home-active-desktop') {
    return (
      <div className="flex h-full w-full flex-col justify-center bg-app-bg p-8 text-ink">
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-4 rounded-3xl border border-hairline bg-page p-6">
          <div className="text-title-section font-bold text-ink">Portfolio</div>
          <PredictionsHomeStrip variant="portfolio" />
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

  let body: React.ReactNode = <PredictionsRoot />;
  switch (screen) {
    case 'explore-mobile':
      body = (
        <div className="flex flex-1 flex-col gap-4 bg-app-bg p-4 text-ink">
          <div className="text-title-tab font-bold text-ink">Explore</div>
          <PredictionsExploreCard closeOnly={fixtureMode === 'closeOnly'} />
        </div>
      );
      break;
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
      body = <PredictionsRoot />;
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
