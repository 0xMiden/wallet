import React, { FC, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';

import RootSuspenseFallback from 'app/a11y/RootSuspenseFallback';
import { OpenInFullPage, useAppEnv } from 'app/env';
import { useAppLifecycleTelemetry } from 'app/hooks/useAppLifecycleTelemetry';
import { useDappApprovalTelemetry } from 'app/hooks/useDappApprovalTelemetry';
import { useScreenVisitTelemetry } from 'app/hooks/useScreenVisitTelemetry';
import FullScreenPage, { defaultPageEntrance, FullScreenPageProps } from 'app/layouts/FullScreenPage';
import MobilePageLayers from 'app/layouts/MobilePageLayers';
import TabLayout from 'app/layouts/TabLayout';
import Earn from 'app/pages/Earn';
import Explore from 'app/pages/Explore';
import HelpImproveWalletPrompt from 'app/pages/HelpImproveWallet';
import Me from 'app/pages/Me';
import MyBadges from 'app/pages/MyBadges';
import OpenSidePanel from 'app/pages/OpenSidePanel';
import { Receive } from 'app/pages/Receive';
import Rewards from 'app/pages/Rewards';
import Settings from 'app/pages/Settings';
import Unlock, { useRetireLockoutOnReady } from 'app/pages/Unlock';
import Welcome from 'app/pages/Welcome';
import { MainnetCountdownBanner } from 'components/MainnetCountdownBanner';
import { ARCADE_COINS_PATH } from 'lib/arcade';
import { ONBOARDING_HANDOFF_ROUTES, OUTSIDE_WALLET_SHELL_ROUTES } from 'lib/extension/side-panel-handoff';
import { isRewardsUiEnabled, isSwapEnabled } from 'lib/feature-flags';
import { backgroundLockPending } from 'lib/lock-up/background-lock';
import type { MarketLensId } from 'lib/markets/types';
import { useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import { useMidenContext } from 'lib/miden/front';
import { isMidenNameSupported } from 'lib/miden/name/config';
import { getMidenNameScope, subscribeMidenNameScope } from 'lib/miden/name/scope';
import { getEffectiveNetworkName, getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { type PerpsAvailabilityState, usePerpsAvailability } from 'lib/perps/use-perps-availability';
import { usePerpsExposureBootstrap } from 'lib/perps/use-perps-exposure-bootstrap';
import { usePerpsTransferReconciler } from 'lib/perps/use-perps-transfer-reconciler';
import { isExtension, isMobile } from 'lib/platform';
import { type PredictionsAvailability, usePredictionsAvailability } from 'lib/predictions/use-predictions-availability';
import { usePredictionsExposureBootstrap } from 'lib/predictions/use-predictions-exposure-bootstrap';
import { usePredictionsTransferReconciler } from 'lib/predictions/use-predictions-transfer-reconciler';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectRedPacketsEnabled } from 'lib/remote-config/values';
import { hasTelemetryChoice } from 'lib/settings/helpers';
import { useWalletStore } from 'lib/store';
import * as Woozie from 'lib/woozie';
import { AlertsHub } from 'screens/alerts/AlertsHub';
import { AlertsRuntimeBridge } from 'screens/alerts/AlertsRuntimeBridge';
import { LoanAction } from 'screens/borrow-flow/LoanAction';
import { LoanPage } from 'screens/borrow-flow/LoanPage';
import { OpenAmount } from 'screens/borrow-flow/OpenAmount';
import { OpenReview } from 'screens/borrow-flow/OpenReview';
import { borrowLoanPath, EARN_PATH, loanActionKindOf } from 'screens/borrow-flow/paths';
import { CommandBridge } from 'screens/command/bridge/CommandBridge';
import { resolveCommandRoute } from 'screens/command/command-routes';
import { CommandShell } from 'screens/command/CommandShell';
import { ADDRESS_BOOK_PATH } from 'screens/contacts/contact-paths';
import { ContactDetailPage } from 'screens/contacts/ContactDetailPage';
import { NewContactPage } from 'screens/contacts/NewContactPage';
import { isDepositScreenPath, PENDING_DEPOSIT_PARAM } from 'screens/deposit-flow/pending-deposit-route';
import DeveloperSettings from 'screens/developer-settings/DeveloperSettings';
import EarnDepositAmount from 'screens/earn-flow/EarnDepositAmount';
import EarnDepositReview from 'screens/earn-flow/EarnDepositReview';
import EarnPositionDetail from 'screens/earn-flow/EarnPositionDetail';
import EarnPositions from 'screens/earn-flow/EarnPositions';
import EarnVaultDetail from 'screens/earn-flow/EarnVaultDetail';
import EarnWithdrawAmount from 'screens/earn-flow/EarnWithdrawAmount';
import EarnWithdrawReview from 'screens/earn-flow/EarnWithdrawReview';
import EarnWithdrawStatus from 'screens/earn-flow/EarnWithdrawStatus';
import { GeneratingTransactionPage } from 'screens/generating-transaction/GeneratingTransaction';
import { MarketsRoot } from 'screens/markets/MarketsRoot';
import MidenNameClaim from 'screens/miden-name/MidenNameClaim';
import MidenNameStatus from 'screens/miden-name/MidenNameStatus';
import { NearIntentsDepositPage } from 'screens/near-intents-flow/NearIntentsDepositPage';
import { PerpsDeposit } from 'screens/perps/PerpsDeposit';
import { PerpsHistory } from 'screens/perps/PerpsHistory';
import { PerpsMarketDetail } from 'screens/perps/PerpsMarketDetail';
import { PerpsOrderEntry } from 'screens/perps/PerpsOrderEntry';
import { PerpsPositionDetail } from 'screens/perps/PerpsPositionDetail';
import { PerpsRecovery } from 'screens/perps/PerpsRecovery';
import { PerpsWithdraw } from 'screens/perps/PerpsWithdraw';
import { PerpsRuntimeProvider } from 'screens/perps/usePerpsRuntime';
import { PredictionsDeposit } from 'screens/predictions/PredictionsDeposit';
import { PredictionsEventDetail } from 'screens/predictions/PredictionsEventDetail';
import { PredictionsHistory } from 'screens/predictions/PredictionsHistory';
import { PredictionsOrderEntry } from 'screens/predictions/PredictionsOrderEntry';
import { PredictionsPositionDetail } from 'screens/predictions/PredictionsPositionDetail';
import { PredictionsRecovery } from 'screens/predictions/PredictionsRecovery';
import { PredictionsWithdraw } from 'screens/predictions/PredictionsWithdraw';
import { ClaimRedPacketScreen } from 'screens/red-packets/ClaimRedPacketScreen';
import { CreateRedPacketScreen } from 'screens/red-packets/CreateRedPacketScreen';
import { RedPacketsScreen } from 'screens/red-packets/RedPacketsScreen';
import { ReviewTransaction } from 'screens/send-flow/ReviewTransaction';
import { SendFlow } from 'screens/send-flow/SendManager';
import { SwapFlow } from 'screens/swap-flow/SwapManager';

import { armHeldOnboardingMark, clearOnboardingPasskeyPassword, useOnboardingFinishing } from './onboarding-finish';
import { ACTIVITY_PENDING_PATH } from './pages/activity-paths';
import { ActivityGroupPage } from './pages/ActivityGroup';
import AllHistory from './pages/AllHistory';
import { ArcadePage } from './pages/ArcadePage';
import BridgeDeposit from './pages/BridgeDeposit';
import Browser from './pages/Browser';
import ForgotPassword from './pages/ForgotPassword/ForgotPassword';
import ForgotPasswordInfo from './pages/ForgotPassword/ForgotPasswordInfo';
import { RECOVER_FUNDS_PATH } from './pages/recover-funds-paths';
import RecoverLockedFundsLock from './pages/RecoverLockedFundsLock';
import ResetRequired from './pages/ResetRequired';
import RotateGuardian from './pages/RotateGuardian';
import RotateGuardianReview from './pages/RotateGuardianReview';
import TokenDetail from './pages/TokenDetail';
import { resolveRootView } from './root-view';
import { HistoryDetails } from './templates/history/HistoryDetails';
import { receiptOpenedFromRow } from './templates/history/receipt-flight';

interface RouteContext {
  popup: boolean;
  sidePanel: boolean;
  fullPage: boolean;
  ready: boolean;
  locked: boolean;
  hydrated: boolean;
  finishingOnboarding: boolean;
  command: boolean;
  search: string;
  perps: PerpsAvailabilityState;
  predictions: PredictionsAvailability;
  redPacketsEnabled: boolean;
}

type RouteFactory = Woozie.Router.ResolveResult<RouteContext>;

// A hand-typed or truncated link can carry a stray `%`, and a URIError thrown here would take down the
// whole route rather than send the user somewhere sensible.
function decodeParam(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

const ReceiptDetailsPage: React.FC<{ transactionId: string }> = ({ transactionId }) => {
  // Latch on mount so TTL expiry after 600ms never flips dissolve -> slide mid-visit.
  const [entrance] = useState<'dissolve' | 'slide'>(() => (receiptOpenedFromRow(transactionId) ? 'dissolve' : 'slide'));
  return (
    <FullScreenPage entrance={entrance}>
      <HistoryDetails key={transactionId} transactionId={transactionId} />
    </FullScreenPage>
  );
};

function decodeNonNegativeInt(value: string | null | undefined): number | undefined {
  const decoded = decodeParam(value);
  if (!decoded || !/^\d+$/.test(decoded)) return undefined;
  const parsed = Number(decoded);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

const MidenNameRoute: FC<{ txId?: string }> = ({ txId }) => {
  const snapshot = useBridgeConfigSnapshot({ load: false });
  const scope = useSyncExternalStore(subscribeMidenNameScope, getMidenNameScope, getMidenNameScope);
  const supported = useSyncExternalStore(subscribeMidenNameScope, isMidenNameSupported, isMidenNameSupported);
  if (supported) {
    return txId ? (
      <FullScreenPage key={`miden-name-status-${txId}`}>
        <MidenNameStatus txId={txId} />
      </FullScreenPage>
    ) : (
      <FullScreenPage entrance="slide" key={scope}>
        <MidenNameClaim />
      </FullScreenPage>
    );
  }
  if (snapshot.status === 'loading' && !snapshot.config) return <RootSuspenseFallback />;
  return <Woozie.Redirect to="/" />;
};

const MARKETS_DEFAULT_LENS = {
  '/markets': 'pulse',
  '/markets/spot': 'spot',
  '/markets/perps': 'perps',
  '/markets/predictions': 'predictions',
  '/perps': 'perps',
  '/predictions': 'predictions'
} as const satisfies Record<string, MarketLensId>;

const ROUTE_MAP = Woozie.Router.createMap<RouteContext>([
  // Onboarding → side panel handoff (Chrome). Placed before the `*`
  // catch-all so it renders regardless of Ready: creating the wallet turns it
  // Ready (the root holds the loading view until the holder navigates here, then
  // Home), and this screen must survive that to let the user open the panel. Still defers to Unlock when locked (e.g. the wallet
  // auto-locks while a tab is parked here) by SKIPping to the `*` catch-all.
  ['/finish-side-panel', (_p, ctx) => (ctx.locked ? Woozie.Router.SKIP : <OpenSidePanel />)],
  // Telemetry consent prompt. Before the `*` catch-all for the same reason
  // as the handoff screen above — it is reached the moment the wallet is created,
  // either side of the Ready flip, so an `onlyReady` guard would make it
  // unreachable and the catch-all would replace it mid-read. Locked SKIPs to
  // Unlock exactly as `/finish-side-panel` does. It also SKIPs once a choice
  // exists: putting "never re-ask" on the route rather than only on the flows
  // that navigate here means a bookmark or hand-typed URL cannot re-open a
  // question the user has already settled.
  [
    '/help-improve-wallet',
    (_p, ctx) => (ctx.locked || hasTelemetryChoice() ? Woozie.Router.SKIP : <HelpImproveWalletPrompt />)
  ],
  ['/reset-required', () => <ResetRequired />],
  [
    '/reset-wallet',
    (_p, ctx) => {
      switch (true) {
        case !ctx.fullPage:
          return <OpenInFullPage />;

        default:
          return <ForgotPassword />;
      }
    }
  ],
  ['/forgot-password-info', () => <ForgotPasswordInfo />],
  [
    '/forgot-password',
    (_p, ctx) => {
      switch (true) {
        case ctx.ready:
          return Woozie.Router.SKIP;

        case !ctx.fullPage:
          return <OpenInFullPage />;

        default:
          return <ForgotPassword />;
      }
    }
  ],
  // Developer endpoint override screen. Reachable during onboarding (before the wallet is
  // ready) via the 7-tap logo unlock on the Welcome screen, so this must be placed ahead of the
  // `*` catch-all below - an onlyReady-wrapped route would never resolve while ctx.ready is
  // false. Deliberately NOT wrapped in onlyReady (see that helper below). Still defers to Unlock
  // when locked: an existing, locked wallet always takes priority over this hidden debug screen.
  // It also waits for the backend state: until then the status reads Idle even for an existing
  // wallet, and the screen would open its no-wallet edit mode.
  [
    '/developer-settings',
    (_p, ctx) =>
      ctx.locked || !ctx.hydrated ? (
        Woozie.Router.SKIP
      ) : (
        <FullScreenPage>
          <DeveloperSettings />
        </FullScreenPage>
      )
  ],
  [
    '*',
    (_p, ctx) => {
      switch (resolveRootView(ctx)) {
        case 'unlock':
          return <Unlock />;

        // Backend not yet heard from (MV3 SW cold-start, status still the initial
        // Idle), or a just-created wallet held by the onboarding finishing mark
        // (app/onboarding-finish): show the loading spinner, NOT onboarding or Home.
        case 'loading':
          return <RootSuspenseFallback data-testid="wallet-route-loading" />;

        case 'welcome':
          return ctx.popup || ctx.sidePanel ? <OpenInFullPage /> : <Welcome />;

        default:
          return Woozie.Router.SKIP;
      }
    }
  ],
  // Tab pages - wrapped in TabLayout with persistent footer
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
  ],
  [
    '/history/:programId?',
    onlyReady(({ programId }, ctx) =>
      ctx.command ? (
        <AllHistory programId={programId} />
      ) : (
        <TabLayout>
          <AllHistory programId={programId} />
        </TabLayout>
      )
    )
  ],
  ['/alerts', onlyReady((_p, ctx) => commandOrSlide(ctx, <AlertsHub />, 'alerts'))],
  // Arcade destinations are native Explore subpages, with the same wallet-ready guard.
  [
    ARCADE_COINS_PATH,
    onlyReady(() => (
      <FullScreenPage entrance="slide">
        <ArcadePage />
      </FullScreenPage>
    ))
  ],
  // One activity group's own page: the feed narrowed to that counterparty or category. `:id` is
  // the counterparty's address or dApp origin. A category group needs only its kind.
  [
    '/activity/group/:kind/:id?',
    onlyReady(({ kind, id }) => (
      <FullScreenPage key={`activity-group-${kind}-${id ?? ''}`} entrance="slide">
        <ActivityGroupPage kind={kind ?? undefined} id={decodeParam(id)} />
      </FullScreenPage>
    ))
  ],
  // Read-only "Network endpoints" screen, linked from the Settings row that's only
  // shown while a developer endpoint override is active. Placed ahead of the
  // generic `/settings/:tabSlug` route below so it matches first (that route's
  // pattern would otherwise swallow this path with tabSlug='network-endpoints').
  [
    '/settings/network-endpoints',
    onlyReady(() => (
      <FullScreenPage entrance="slide">
        <DeveloperSettings readOnly />
      </FullScreenPage>
    ))
  ],
  // One lock of the "Recover locked bridge funds" settings page (the `recover-funds` tab), with its sponsor in the
  // `address` query. Three segments, so the generic `/settings/:tabSlug?` route below cannot match it. It slides over
  // the list, which stays mounted beneath it and scans again after an action here.
  [
    `${RECOVER_FUNDS_PATH}/:chainId/:lockId`,
    onlyReady(({ chainId, lockId }) => (
      <FullScreenPage key={`recover-funds-${chainId ?? ''}-${lockId ?? ''}`} entrance="slide">
        <RecoverLockedFundsLock chainId={chainId} lockId={lockId} />
      </FullScreenPage>
    ))
  ],
  // Me is the personal tab. Its badge collection is a pushed page so the profile
  // remains mounted underneath and the tab bar cannot cover the catalog.
  [
    '/me/badges',
    onlyReady(() => (
      <FullScreenPage entrance="slide">
        <MyBadges />
      </FullScreenPage>
    ))
  ],
  [
    '/rewards/:tab',
    onlyReady(({ tab }, ctx) =>
      isRewardsUiEnabled() ? (
        commandOrSlide(ctx, <Rewards tab={tab ?? undefined} />, 'rewards')
      ) : (
        <Woozie.Redirect to={tab === 'badges' ? '/me/badges' : '/me'} />
      )
    )
  ],
  [
    '/rewards',
    onlyReady((_params, ctx) =>
      isRewardsUiEnabled() ? commandOrSlide(ctx, <Rewards />, 'rewards') : <Woozie.Redirect to="/me" />
    )
  ],
  [
    '/me',
    onlyReady(() => (
      <TabLayout>
        <Me />
      </TabLayout>
    ))
  ],
  // Old Settings links open Profile, which contains the settings menu.
  ['/settings', onlyReady(() => <Woozie.Redirect to="/me" />)],
  [
    '/settings/:tabSlug',
    onlyReady(({ tabSlug }) => (
      <FullScreenPage key="settings" entrance="slide">
        <Settings tabSlug={tabSlug} />
      </FullScreenPage>
    ))
  ],
  [
    '/browser',
    onlyReady(() => (
      <TabLayout>
        <Browser />
      </TabLayout>
    ))
  ],
  // Full-screen pages - wrapped in FullScreenPage for slide animation
  [
    // Before `/receive`. The deposit page of one NEAR Intents tracking row, keyed on the row id so a
    // route change to another row mounts a new page with its own countdown.
    '/receive/near-intents/:rowId',
    onlyReady(({ rowId }) => {
      const decoded = decodeParam(rowId);
      if (decoded === undefined) return <Woozie.Redirect to="/receive" />;
      return (
        <FullScreenPage key={`near-intents-deposit-${rowId}`} entrance="slide">
          <NearIntentsDepositPage rowId={decoded} />
        </FullScreenPage>
      );
    })
  ],
  [
    '/receive',
    onlyReady((_params, ctx) =>
      ctx.command ? (
        <Receive />
      ) : (
        <TabLayout>
          <Receive />
        </TabLayout>
      )
    )
  ],
  [
    '/rotate-guardian',
    onlyReady(() => (
      <FullScreenPage>
        <RotateGuardian />
      </FullScreenPage>
    ))
  ],
  [
    '/rotate-guardian/review',
    onlyReady(() => (
      <FullScreenPage>
        <RotateGuardianReview />
      </FullScreenPage>
    ))
  ],
  [
    '/bridge/deposit',
    onlyReady((_params, ctx) =>
      ctx.command ? (
        <CommandBridge />
      ) : (
        <FullScreenPage>
          <BridgeDeposit />
        </FullScreenPage>
      )
    )
  ],
  [
    '/history-details/:transactionId',
    // Keyed on the id: the receipt holds a transaction's worth of state and two
    // pollers keyed on its order, and it only loads when it has no entry yet. A
    // route change that reconciles in place would therefore keep showing — and
    // keep polling for — the previous transaction indefinitely.
    onlyReady(({ transactionId }, ctx) =>
      ctx.command ? (
        <HistoryDetails key={transactionId} transactionId={transactionId!} />
      ) : (
        <ReceiptDetailsPage key={`history-details-${transactionId}`} transactionId={transactionId!} />
      )
    )
  ],
  // `/contacts/new` first: the `:address` route below would otherwise match it.
  [
    '/contacts/new',
    onlyReady(() => (
      <FullScreenPage entrance="slide">
        <NewContactPage />
      </FullScreenPage>
    ))
  ],
  [
    '/contacts/:address',
    onlyReady(({ address }) => {
      const decoded = decodeParam(address);
      if (decoded === undefined) return <Woozie.Redirect to={ADDRESS_BOOK_PATH} />;
      return (
        <FullScreenPage key={`contact-${address}`} entrance="slide">
          <ContactDetailPage address={decoded} />
        </FullScreenPage>
      );
    })
  ],
  [
    '/token-detail/:tokenId',
    onlyReady(({ tokenId }, ctx) =>
      ctx.command ? (
        <TokenDetail key={`token-detail-${tokenId}`} tokenId={tokenId!} />
      ) : (
        <FullScreenPage key={`token-detail-${tokenId}`}>
          <TokenDetail tokenId={tokenId!} />
        </FullScreenPage>
      )
    )
  ],
  [
    // Full-screen review page — registered before /send (earn convention).
    // The send form hands off here via query params; see send-flow/send-draft.ts.
    '/send/review',
    onlyReady((_params, ctx) =>
      ctx.command ? (
        <ReviewTransaction />
      ) : (
        <FullScreenPage entrance="dissolve">
          <ReviewTransaction />
        </FullScreenPage>
      )
    )
  ],
  [
    '/send',
    onlyReady((_params, ctx) =>
      ctx.command ? (
        <SendFlow isLoading={false} />
      ) : (
        <TabLayout>
          <SendFlow isLoading={false} />
        </TabLayout>
      )
    )
  ],
  [
    // Swap is disabled on iOS (App Store Guideline 3.1.5(iii) — see
    // isSwapEnabled). The tab and the Swap pane are already hidden there; this
    // redirects any deep link / stale navigation to `/swap` back home so the
    // exchange surface is unreachable on iOS.
    '/swap',
    onlyReady((_params, ctx) =>
      isSwapEnabled() ? (
        ctx.command ? (
          <SwapFlow />
        ) : (
          <TabLayout>
            <SwapFlow />
          </TabLayout>
        )
      ) : (
        <Woozie.Redirect to="/" />
      )
    )
  ],
  [
    '/earn/borrow/new',
    onlyReady(() => (
      <FullScreenPage>
        <OpenAmount />
      </FullScreenPage>
    ))
  ],
  [
    '/earn/borrow/review',
    onlyReady(() => (
      <FullScreenPage>
        <OpenReview />
      </FullScreenPage>
    ))
  ],
  // A loan id is `<account>:<index>`, encoded in the path. These two come after the fixed names above.
  [
    '/earn/borrow/:loanId/:kind',
    onlyReady(({ loanId, kind }) => {
      const id = decodeParam(loanId);
      const action = loanActionKindOf(kind);
      return id && action ? (
        <FullScreenPage>
          <LoanAction loanId={id} kind={action} />
        </FullScreenPage>
      ) : (
        <Woozie.Redirect to={id ? borrowLoanPath(id) : EARN_PATH} />
      );
    })
  ],
  [
    '/earn/borrow/:loanId',
    onlyReady(({ loanId }) => {
      const id = decodeParam(loanId);
      return id ? (
        <FullScreenPage>
          <LoanPage loanId={id} />
        </FullScreenPage>
      ) : (
        <Woozie.Redirect to={EARN_PATH} />
      );
    })
  ],
  [
    '/earn/vaults/:vaultId/deposit/review',
    onlyReady(({ vaultId }, ctx) =>
      ctx.command ? (
        <EarnDepositReview vaultId={vaultId!} />
      ) : (
        <FullScreenPage>
          <EarnDepositReview vaultId={vaultId!} />
        </FullScreenPage>
      )
    )
  ],
  [
    '/earn/vaults/:vaultId/deposit',
    onlyReady(({ vaultId }, ctx) =>
      ctx.command ? (
        <EarnDepositAmount vaultId={vaultId!} />
      ) : (
        <FullScreenPage>
          <EarnDepositAmount vaultId={vaultId!} />
        </FullScreenPage>
      )
    )
  ],
  [
    '/earn/vaults/:vaultId',
    onlyReady(({ vaultId }, ctx) =>
      ctx.command ? (
        <EarnVaultDetail vaultId={vaultId!} />
      ) : (
        <FullScreenPage>
          <EarnVaultDetail vaultId={vaultId!} />
        </FullScreenPage>
      )
    )
  ],
  [
    '/earn/withdraw-status/:txId',
    onlyReady(({ txId }, ctx) =>
      ctx.command ? (
        <EarnWithdrawStatus txId={txId!} />
      ) : (
        <FullScreenPage>
          <EarnWithdrawStatus txId={txId!} />
        </FullScreenPage>
      )
    )
  ],
  [
    '/earn/positions/:positionId/withdraw',
    onlyReady(({ positionId }, ctx) =>
      ctx.command ? (
        <EarnWithdrawAmount positionId={positionId!} />
      ) : (
        <FullScreenPage>
          <EarnWithdrawAmount positionId={positionId!} />
        </FullScreenPage>
      )
    )
  ],
  [
    '/earn/positions/:positionId/withdraw/review',
    onlyReady(({ positionId }, ctx) =>
      ctx.command ? (
        <EarnWithdrawReview positionId={positionId!} />
      ) : (
        <FullScreenPage>
          <EarnWithdrawReview positionId={positionId!} />
        </FullScreenPage>
      )
    )
  ],
  [
    '/earn/positions/:positionId',
    onlyReady(({ positionId }, ctx) =>
      ctx.command ? (
        <EarnPositionDetail positionId={positionId!} />
      ) : (
        <FullScreenPage>
          <EarnPositionDetail positionId={positionId!} />
        </FullScreenPage>
      )
    )
  ],
  [
    '/earn/positions',
    onlyReady((_params, ctx) =>
      ctx.command ? (
        <EarnPositions />
      ) : (
        <FullScreenPage>
          <EarnPositions />
        </FullScreenPage>
      )
    )
  ],
  [
    '/earn',
    onlyReady((_params, ctx) =>
      ctx.command ? (
        <Earn />
      ) : (
        <TabLayout>
          <></>
        </TabLayout>
      )
    )
  ],
  [
    '/generating-transaction/:txId',
    onlyReady(({ txId }, ctx) =>
      ctx.command ? (
        <GeneratingTransactionPage txId={txId!} />
      ) : (
        <FullScreenPage entrance="fade">
          <GeneratingTransactionPage txId={txId!} />
        </FullScreenPage>
      )
    )
  ],
  [
    '/generating-transaction-full/:txId',
    onlyReady(({ txId }, ctx) =>
      ctx.command ? (
        <GeneratingTransactionPage txId={txId!} keepOpen={true} />
      ) : (
        <FullScreenPage entrance="fade">
          <GeneratingTransactionPage txId={txId!} keepOpen={true} />
        </FullScreenPage>
      )
    )
  ],
  // The retired Pending notes page: an old link or a restored URL still lands where it went.
  ['/pending-notes', () => <Woozie.Redirect to={ACTIVITY_PENDING_PATH} />],
  [
    '/markets/spot',
    onlyReady((_params, ctx) =>
      ctx.command ? (
        <MarketsRoot initialLens={MARKETS_DEFAULT_LENS['/markets/spot']} routePath="/markets/spot" />
      ) : (
        <FullScreenPage entrance="slide">
          <MarketsRoot initialLens={MARKETS_DEFAULT_LENS['/markets/spot']} routePath="/markets/spot" />
        </FullScreenPage>
      )
    )
  ],
  [
    '/markets/perps',
    onlyReady((_params, ctx) => {
      if (!ctx.perps.configResolved) return <RootSuspenseFallback />;
      if (!ctx.perps.canOpenPerps) return <Woozie.Redirect to="/markets" />;
      return ctx.command ? (
        <MarketsRoot initialLens={MARKETS_DEFAULT_LENS['/markets/perps']} routePath="/markets/perps" />
      ) : (
        <FullScreenPage entrance="slide">
          <MarketsRoot initialLens={MARKETS_DEFAULT_LENS['/markets/perps']} routePath="/markets/perps" />
        </FullScreenPage>
      );
    })
  ],
  [
    '/markets/predictions',
    onlyReady((_params, ctx) => {
      if (!ctx.predictions.configResolved) return <RootSuspenseFallback />;
      if (!ctx.predictions.canOpenPredictions) return <Woozie.Redirect to="/markets" />;
      return ctx.command ? (
        <MarketsRoot initialLens={MARKETS_DEFAULT_LENS['/markets/predictions']} routePath="/markets/predictions" />
      ) : (
        <FullScreenPage entrance="slide">
          <MarketsRoot initialLens={MARKETS_DEFAULT_LENS['/markets/predictions']} routePath="/markets/predictions" />
        </FullScreenPage>
      );
    })
  ],
  // Leaving initialLens unset preserves the stored lens. The map supplies the runtime default.
  [
    '/markets',
    onlyReady((_params, ctx) =>
      ctx.command ? (
        <MarketsRoot routePath="/markets" />
      ) : (
        <FullScreenPage entrance="slide">
          <MarketsRoot routePath="/markets" />
        </FullScreenPage>
      )
    )
  ],
  [
    '/perps/recovery',
    onlyReady((_params, ctx) => {
      if (!ctx.perps.configResolved) return <RootSuspenseFallback />;
      if (!ctx.perps.recoveryAvailable) return <Woozie.Redirect to="/" />;
      return ctx.command ? (
        <PerpsRecovery />
      ) : (
        <FullScreenPage entrance="slide">
          <PerpsRecovery />
        </FullScreenPage>
      );
    })
  ],
  [
    '/perps/deposit',
    onlyReady((_params, ctx) => {
      if (!ctx.perps.configResolved) return <RootSuspenseFallback />;
      if (!ctx.perps.canOpenPerps) return <Woozie.Redirect to="/" />;
      if (ctx.perps.closeOnly) return <Woozie.Redirect to="/perps" />;
      return ctx.command ? (
        <PerpsDeposit />
      ) : (
        <FullScreenPage entrance="slide">
          <PerpsDeposit />
        </FullScreenPage>
      );
    })
  ],
  [
    '/perps/withdraw',
    onlyReady((_params, ctx) => {
      if (!ctx.perps.configResolved) return <RootSuspenseFallback />;
      if (!ctx.perps.canOpenPerps) return <Woozie.Redirect to="/" />;
      return ctx.command ? (
        <PerpsWithdraw />
      ) : (
        <FullScreenPage entrance="slide">
          <PerpsWithdraw />
        </FullScreenPage>
      );
    })
  ],
  [
    '/perps/history',
    onlyReady((_params, ctx) => {
      if (!ctx.perps.configResolved) return <RootSuspenseFallback />;
      if (!ctx.perps.canOpenPerps) return <Woozie.Redirect to="/" />;
      return ctx.command ? (
        <PerpsHistory />
      ) : (
        <FullScreenPage entrance="slide">
          <PerpsHistory />
        </FullScreenPage>
      );
    })
  ],
  [
    '/perps/market/:coin',
    onlyReady(({ coin }, ctx) => {
      if (!ctx.perps.configResolved) return <RootSuspenseFallback />;
      if (!ctx.perps.canOpenPerps) return <Woozie.Redirect to="/" />;
      const decoded = decodeParam(coin);
      if (!decoded) return <Woozie.Redirect to="/perps" />;
      return ctx.command ? (
        <PerpsMarketDetail key={`perps-market-${decoded}`} coin={decoded} />
      ) : (
        <FullScreenPage key={`perps-market-${decoded}`} entrance="slide">
          <PerpsMarketDetail coin={decoded} />
        </FullScreenPage>
      );
    })
  ],
  [
    '/perps/trade/:coin',
    onlyReady(({ coin }, ctx) => {
      if (!ctx.perps.configResolved) return <RootSuspenseFallback />;
      if (!ctx.perps.canOpenPerps) return <Woozie.Redirect to="/" />;
      if (ctx.perps.closeOnly) return <Woozie.Redirect to="/perps" />;
      const decoded = decodeParam(coin);
      if (!decoded) return <Woozie.Redirect to="/perps" />;
      return ctx.command ? (
        <PerpsOrderEntry key={`perps-trade-${decoded}`} coin={decoded} />
      ) : (
        <FullScreenPage key={`perps-trade-${decoded}`} entrance="slide">
          <PerpsOrderEntry coin={decoded} />
        </FullScreenPage>
      );
    })
  ],
  [
    '/perps/position/:coin',
    onlyReady(({ coin }, ctx) => {
      if (!ctx.perps.configResolved) return <RootSuspenseFallback />;
      if (!ctx.perps.canOpenPerps) return <Woozie.Redirect to="/" />;
      const decoded = decodeParam(coin);
      if (!decoded) return <Woozie.Redirect to="/perps" />;
      return ctx.command ? (
        <PerpsPositionDetail key={`perps-position-${decoded}`} coin={decoded} />
      ) : (
        <FullScreenPage key={`perps-position-${decoded}`} entrance="slide">
          <PerpsPositionDetail coin={decoded} />
        </FullScreenPage>
      );
    })
  ],
  ['/red-packets/create', onlyReady((_params, ctx) => renderRedPacketRoute(ctx, <CreateRedPacketScreen />))],
  ['/red-packets/claim', onlyReady((_params, ctx) => renderRedPacketRoute(ctx, <ClaimRedPacketScreen />))],
  ['/red-packets', onlyReady((_params, ctx) => renderRedPacketRoute(ctx, <RedPacketsScreen />))],
  [
    '/perps',
    onlyReady((_params, ctx) => {
      if (!ctx.perps.configResolved) return <RootSuspenseFallback />;
      if (!ctx.perps.canOpenPerps) return <Woozie.Redirect to="/" />;
      return ctx.command ? (
        <MarketsRoot initialLens={MARKETS_DEFAULT_LENS['/perps']} routePath="/perps" />
      ) : (
        <FullScreenPage entrance="slide">
          <MarketsRoot initialLens={MARKETS_DEFAULT_LENS['/perps']} routePath="/perps" />
        </FullScreenPage>
      );
    })
  ],
  [
    '/predictions/recovery',
    onlyPredictions((_params, ctx) => commandOrSlide(ctx, <PredictionsRecovery />), { recovery: true })
  ],
  [
    '/predictions/deposit',
    onlyPredictions((_params, ctx) => {
      if (ctx.predictions.closeOnly) return <Woozie.Redirect to="/predictions" />;
      return commandOrSlide(ctx, <PredictionsDeposit />);
    })
  ],
  ['/predictions/withdraw', onlyPredictions((_params, ctx) => commandOrSlide(ctx, <PredictionsWithdraw />))],
  ['/predictions/history', onlyPredictions((_params, ctx) => commandOrSlide(ctx, <PredictionsHistory />))],
  [
    '/predictions/event/:eventId',
    onlyPredictions(({ eventId }, ctx) => {
      const id = decodeNonNegativeInt(eventId);
      if (id === undefined) return <Woozie.Redirect to="/predictions" />;
      return commandOrSlide(ctx, <PredictionsEventDetail eventId={id} />, `predictions-event-${id}`);
    })
  ],
  [
    '/predictions/trade/:outcomeId',
    onlyPredictions(({ outcomeId }, ctx) => {
      if (ctx.predictions.closeOnly && new URLSearchParams(ctx.search).get('action') !== 'sell') {
        return <Woozie.Redirect to="/predictions" />;
      }
      const id = decodeNonNegativeInt(outcomeId);
      if (id === undefined) return <Woozie.Redirect to="/predictions" />;
      return commandOrSlide(ctx, <PredictionsOrderEntry outcomeId={id} />, `predictions-trade-${id}`);
    })
  ],
  [
    '/predictions/position/:encoding',
    onlyPredictions(({ encoding }, ctx) => {
      const enc = decodeNonNegativeInt(encoding);
      if (enc === undefined) return <Woozie.Redirect to="/predictions" />;
      return commandOrSlide(ctx, <PredictionsPositionDetail encoding={enc} />, `predictions-position-${enc}`);
    })
  ],
  [
    '/predictions',
    onlyPredictions((_params, ctx) =>
      ctx.command ? (
        <MarketsRoot initialLens={MARKETS_DEFAULT_LENS['/predictions']} routePath="/predictions" />
      ) : (
        <FullScreenPage entrance="slide">
          <MarketsRoot initialLens={MARKETS_DEFAULT_LENS['/predictions']} routePath="/predictions" />
        </FullScreenPage>
      )
    )
  ],
  // Miden Name: the status page first, so that `/miden-name` does not take its path.
  // The claim form navigates here with Replace, so Back from the status page skips the form.
  ['/miden-name/status/:txId', onlyReady(({ txId }) => <MidenNameRoute txId={txId ?? undefined} />)],
  ['/miden-name', onlyReady(() => <MidenNameRoute />)],
  ['*', () => <Woozie.Redirect to="/" />]
]);

const PageRouter: FC = () => {
  const location = Woozie.useLocation();
  const { trigger, pathname, search, navigationSource } = location;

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
  const perps = usePerpsAvailability();
  const predictions = usePredictionsAvailability();
  const redPacketsEnabled = selectRedPacketsEnabled(useBridgeConfigSnapshot({ load: false }));
  const accountId = useWalletStore(state => state.currentAccount?.publicKey);
  usePerpsExposureBootstrap(miden.ready, accountId, perps.snapshot);
  usePerpsTransferReconciler(
    miden.ready && !miden.locked && perps.configResolved,
    accountId,
    perps.snapshot,
    perps.closeOnly || !perps.tradeAvailable
  );
  usePredictionsExposureBootstrap(miden.ready, accountId, predictions.snapshot);
  usePredictionsTransferReconciler(
    miden.ready && !miden.locked && predictions.configResolved,
    accountId,
    predictions.snapshot,
    predictions.closeOnly || !predictions.tradeAvailable
  );
  const lockPending = backgroundLockPending.useValue();
  useLayoutEffect(() => {
    if (miden.locked || lockPending || !ONBOARDING_HANDOFF_ROUTES.has(pathname)) clearOnboardingPasskeyPassword();
  }, [miden.locked, lockPending, pathname]);
  // A pending-deposit link (`/bridge/deposit?pending=<id>`: the arrival notice, the Home row) names one relay deposit,
  // which only the Deposit flow shows. It gets no Command route, so the full-page window draws `BridgeDeposit` for it
  // and not the Command bridge, which reads no pending deposit.
  const pendingDepositLink = isDepositScreenPath(pathname) && new URLSearchParams(search).has(PENDING_DEPOSIT_PARAM);
  const commandRoute = pendingDepositLink ? null : resolveCommandRoute(pathname);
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

  const tradeSearch =
    pathname.startsWith('/predictions/trade/') && predictions.closeOnly ? (location.search ?? '') : '';

  const ctx = useMemo<RouteContext>(
    () => ({
      popup: appEnv.popup,
      sidePanel: appEnv.sidePanel,
      fullPage: appEnv.fullPage,
      ready: miden.ready,
      locked: miden.locked,
      hydrated: miden.hydrated,
      finishingOnboarding,
      command: commandEnabled,
      search: tradeSearch,
      perps,
      predictions,
      redPacketsEnabled
    }),
    [
      appEnv.popup,
      appEnv.sidePanel,
      appEnv.fullPage,
      miden,
      finishingOnboarding,
      commandEnabled,
      tradeSearch,
      perps,
      predictions,
      redPacketsEnabled
    ]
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

  const page = useMemo(() => Woozie.Router.resolve(ROUTE_MAP, pathname, ctx), [pathname, ctx]);

  // Locking must remove all wallet pages without waiting for an animation, so
  // the layer stack is skipped until the wallet is ready, unlocked and hydrated.
  const tabPage = React.isValidElement(page) && page.type === TabLayout;
  const entrance =
    React.isValidElement<FullScreenPageProps>(page) && page.type === FullScreenPage
      ? (page.props.entrance ?? defaultPageEntrance())
      : undefined;
  // A dissolving page is a stacked page on mobile; elsewhere it is a plain fade.
  const dissolve = entrance === 'dissolve' && isMobile();
  const slide = entrance === 'slide' || dissolve;
  const walletOpen = ctx.ready && !ctx.locked && ctx.hydrated;
  const routeLensOverride = useMarketsWatchlistStore(s => s.routeLensOverride);
  const perpsRuntimeActive =
    walletOpen &&
    Boolean(accountId) &&
    !lockPending &&
    perps.configResolved &&
    isEnabledPerpsRoute(pathname, perps, routeLensOverride);
  // The banner follows the router's own root view (not locked, hydrated, ready, and not holding for
  // onboarding to finish) and stays off the onboarding and recovery routes.
  const appView = resolveRootView(ctx) === 'app';
  const showCountdown = appView && !OUTSIDE_WALLET_SHELL_ROUTES.has(pathname);
  // Which screen the usable wallet shows, and for how long it is visible.
  useScreenVisitTelemetry(appView, pathname, trigger, navigationSource);
  // The full cover is `BackgroundLockCover` in App. Dropping the pages here unmounts them, which parks the foreground
  // dApp and hides its native window, which a DOM cover cannot do.
  const slidePageKey = pathname === '/rewards' || pathname.startsWith('/rewards/') ? '/rewards' : pathname;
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
      <MobilePageLayers pageKey={tabPage ? 'tabs' : slidePageKey} slide={slide} dissolve={dissolve} location={location}>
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
      <AlertsRuntimeBridge />
      <div className="relative min-h-0 flex-1">
        <PerpsRuntimeProvider active={perpsRuntimeActive} skipTransferReconcile>
          {layered}
        </PerpsRuntimeProvider>
      </div>
    </div>
  );
};

export default PageRouter;

function isMarketsDefaultLensPath(pathname: string): pathname is keyof typeof MARKETS_DEFAULT_LENS {
  return pathname in MARKETS_DEFAULT_LENS;
}

function isEnabledPerpsRoute(
  pathname: string,
  perps: PerpsAvailabilityState,
  routeLensOverride: { pathname: string; lens: MarketLensId } | null
): boolean {
  if (pathname === '/perps/recovery') {
    return perps.recoveryAvailable;
  }
  if (pathname.startsWith('/perps/')) {
    return perps.canOpenPerps;
  }
  if (isMarketsDefaultLensPath(pathname)) {
    const effectiveLens =
      routeLensOverride?.pathname === pathname ? routeLensOverride.lens : MARKETS_DEFAULT_LENS[pathname];
    return effectiveLens === 'perps' ? perps.canOpenPerps : false;
  }
  return false;
}

function onlyReady(factory: RouteFactory): RouteFactory {
  return (params, ctx) => (ctx.ready ? factory(params, ctx) : Woozie.Router.SKIP);
}

function onlyPredictions(factory: RouteFactory, { recovery = false }: { recovery?: boolean } = {}): RouteFactory {
  return onlyReady((params, ctx) => {
    if (!ctx.predictions.configResolved) return <RootSuspenseFallback />;
    const allowed = recovery ? ctx.predictions.recoveryAvailable : ctx.predictions.canOpenPredictions;
    if (!allowed) return <Woozie.Redirect to="/" />;
    return factory(params, ctx);
  });
}

function commandOrSlide(ctx: RouteContext, content: React.ReactElement, key?: string): React.ReactElement {
  if (ctx.command) {
    return key ? React.cloneElement(content, { key }) : content;
  }
  return key ? (
    <FullScreenPage key={key} entrance="slide">
      {content}
    </FullScreenPage>
  ) : (
    <FullScreenPage entrance="slide">{content}</FullScreenPage>
  );
}

function renderRedPacketRoute(ctx: RouteContext, content: React.ReactElement): React.ReactElement {
  return ctx.redPacketsEnabled ? commandOrSlide(ctx, content) : <Woozie.Redirect to="/" />;
}
