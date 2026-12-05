import React, { FC, useEffect, useLayoutEffect, useMemo, useState } from 'react';

import RootSuspenseFallback from 'app/a11y/RootSuspenseFallback';
import { OpenInFullPage, useAppEnv } from 'app/env';
import { useAppLifecycleTelemetry } from 'app/hooks/useAppLifecycleTelemetry';
import { useDappApprovalTelemetry } from 'app/hooks/useDappApprovalTelemetry';
import { useScreenVisitTelemetry } from 'app/hooks/useScreenVisitTelemetry';
import FullScreenPage, { defaultPageEntrance, FullScreenPageProps } from 'app/layouts/FullScreenPage';
import MobilePageLayers from 'app/layouts/MobilePageLayers';
import TabLayout from 'app/layouts/TabLayout';
import Explore from 'app/pages/Explore';
import Unlock, { useRetireLockoutOnReady } from 'app/pages/Unlock';
import Welcome from 'app/pages/Welcome';
import { MainnetCountdownBanner } from 'components/MainnetCountdownBanner';
import { ONBOARDING_HANDOFF_ROUTES, OUTSIDE_WALLET_SHELL_ROUTES } from 'lib/extension/side-panel-handoff';
import { backgroundLockPending } from 'lib/lock-up/background-lock';
import { useMidenContext } from 'lib/miden/front';
import { getEffectiveNetworkName, getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { isExtension } from 'lib/platform';
import { useWalletStore } from 'lib/store';
import * as Woozie from 'lib/woozie';
import { resolveCommandRoute } from 'screens/command/command-routes';
import { CommandShell } from 'screens/command/CommandShell';

import { armHeldOnboardingMark, clearOnboardingPasskeyPassword, useOnboardingFinishing } from './onboarding-finish';
import { resolveRootView } from './root-view';

export interface RouteContext {
  popup: boolean;
  sidePanel: boolean;
  fullPage: boolean;
  ready: boolean;
  locked: boolean;
  hydrated: boolean;
  finishingOnboarding: boolean;
  command: boolean;
}

const homeRouteMap = Woozie.Router.createMap<RouteContext>([
  [
    '/',
    (_p, ctx) => {
      switch (resolveRootView(ctx)) {
        case 'app':
          return ctx.command ? (
            <></>
          ) : (
            <TabLayout>
              <Explore />
            </TabLayout>
          );

        case 'unlock':
          return <Unlock />;

        case 'loading':
          return <RootSuspenseFallback data-testid="wallet-route-loading" />;

        default:
          return ctx.popup || ctx.sidePanel ? <OpenInFullPage /> : <Welcome />;
      }
    }
  ]
]);

const PageRouter: FC = () => {
  const location = Woozie.useLocation();
  const { trigger, pathname } = location;

  // Scroll to top after new location pushed.
  useLayoutEffect(() => {
    if (trigger === Woozie.HistoryAction.Push) {
      window.scrollTo(0, 0);
    }

    if (pathname === '/') {
      Woozie.resetHistoryPosition();
    }
  }, [trigger, pathname]);

  const appEnv = useAppEnv();
  const miden = useMidenContext();
  const finishingOnboarding = useOnboardingFinishing();
  const accountId = useWalletStore(state => state.currentAccount?.publicKey);
  const lockPending = backgroundLockPending.useValue();
  useLayoutEffect(() => {
    if (miden.locked || lockPending || !ONBOARDING_HANDOFF_ROUTES.has(pathname)) clearOnboardingPasskeyPassword();
  }, [miden.locked, lockPending, pathname]);
  const commandRoute = resolveCommandRoute(pathname);
  const commandEnabled =
    isExtension() &&
    appEnv.fullPage &&
    !appEnv.confirmWindow &&
    !!accountId &&
    !lockPending &&
    !!commandRoute &&
    resolveRootView({ ready: miden.ready, locked: miden.locked, hydrated: miden.hydrated, finishingOnboarding }) ===
      'app';
  const scope =
    commandEnabled && accountId
      ? { accountId, network: getEffectiveNetworkName(), rpcUrl: getEffectiveRpcUrl() }
      : null;

  const ctx = useMemo<RouteContext>(
    () => ({
      popup: appEnv.popup,
      sidePanel: appEnv.sidePanel,
      fullPage: appEnv.fullPage,
      ready: miden.ready,
      locked: miden.locked,
      hydrated: miden.hydrated,
      finishingOnboarding,
      command: commandEnabled
    }),
    [appEnv.popup, appEnv.sidePanel, appEnv.fullPage, miden, finishingOnboarding, commandEnabled]
  );
  // Once the hold is on screen its safety clock must run, however long the holder's registration still takes.
  useEffect(() => {
    if (miden.ready && finishingOnboarding) armHeldOnboardingMark();
  }, [miden.ready, finishingOnboarding]);
  // Telemetry reports the wallet's own state, not the frame onboarding holds back.
  const lifecycleCtx = useMemo(
    () => ({ ready: miden.ready, locked: miden.locked, hydrated: miden.hydrated }),
    [miden.ready, miden.locked, miden.hydrated]
  );

  // The `open` / `return` telemetry flows live here rather than in `app/App`
  // because this is the first component that can read wallet readiness — `App`
  // is what mounts `MidenProvider`.
  useAppLifecycleTelemetry(lifecycleCtx);
  // dApp approvals report from the confirmation store, which cannot import
  // telemetry itself — see the hook.
  useDappApprovalTelemetry();
  useRetireLockoutOnReady(miden.ready);

  const home = useMemo(() => Woozie.Router.resolve(homeRouteMap, pathname, ctx), [pathname, ctx]);
  const otherRoutesNeeded = home === null;
  const [secondary, setSecondary] = useState<
    { routes: Woozie.Router.RouteMap<RouteContext> } | { error: unknown }
  >();
  useEffect(() => {
    if (!otherRoutesNeeded || secondary) return;
    let cancelled = false;
    void import('./secondary-route-map').then(
      ({ secondaryRouteMap }) => {
        if (!cancelled) setSecondary({ routes: secondaryRouteMap });
      },
      error => {
        if (!cancelled) setSecondary({ error });
      }
    );
    return () => {
      cancelled = true;
    };
  }, [otherRoutesNeeded, secondary]);
  const page = useMemo(() => {
    if (home !== null) return home;
    if (!secondary) return <RootSuspenseFallback data-testid="wallet-route-loading" />;
    if ('error' in secondary) throw secondary.error;
    return Woozie.Router.resolve(secondary.routes, pathname, ctx);
  }, [ctx, home, pathname, secondary]);

  // Locking must remove all wallet pages without waiting for an animation, so
  // the layer stack is skipped until the wallet is ready, unlocked and hydrated.
  const tabPage = React.isValidElement(page) && page.type === TabLayout;
  const slide =
    React.isValidElement<FullScreenPageProps>(page) &&
    page.type === FullScreenPage &&
    (page.props.entrance ?? defaultPageEntrance()) === 'slide';
  const walletOpen = ctx.ready && !ctx.locked && ctx.hydrated;
  // The banner follows the router's own root view (not locked, hydrated, ready, and not holding for
  // onboarding to finish) and stays off the onboarding and recovery routes.
  const appView = resolveRootView(ctx) === 'app';
  const showCountdown = appView && !OUTSIDE_WALLET_SHELL_ROUTES.has(pathname);
  // Which screen the usable wallet shows, and for how long it is visible.
  useScreenVisitTelemetry(appView, pathname, trigger);
  // The full cover is `BackgroundLockCover` in App. Dropping the pages here unmounts them, which parks the foreground
  // dApp and hides its native window, which a DOM cover cannot do.
  const layered =
    lockPending && ctx.ready ? (
      <RootSuspenseFallback data-testid="wallet-pages-parked" />
    ) : !walletOpen ? (
      page
    ) : commandEnabled && scope && commandRoute ? (
      <CommandShell
        key={JSON.stringify([scope.accountId, scope.network, scope.rpcUrl])}
        scope={scope}
        route={commandRoute}
      >
        {page}
      </CommandShell>
    ) : (
      <MobilePageLayers pageKey={tabPage ? 'tabs' : pathname} slide={slide} location={location}>
        {page}
      </MobilePageLayers>
    );

  // The mainnet countdown sits above every page of the open wallet, over the layer stack and so
  // over Home's action bar, and never over Unlock or onboarding. The layer stack fills the height
  // left under it. The test network itself is named on the screens that commit value
  // (NetworkModeBanner), not here.
  return (
    <div
      className="relative flex h-full min-h-0 w-full flex-col"
      data-sidebar-home-view={ctx.sidePanel && pathname === '/' && appView ? '' : undefined}
    >
      {showCountdown && <MainnetCountdownBanner />}
      <div className="relative min-h-0 flex-1">{layered}</div>
    </div>
  );
};

export default PageRouter;
