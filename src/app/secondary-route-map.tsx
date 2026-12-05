import React from 'react';

import RootSuspenseFallback from 'app/a11y/RootSuspenseFallback';
import { OpenInFullPage } from 'app/env';
import FullScreenPage from 'app/layouts/FullScreenPage';
import TabLayout from 'app/layouts/TabLayout';
import Earn from 'app/pages/Earn';
import HelpImproveWalletPrompt from 'app/pages/HelpImproveWallet';
import Me from 'app/pages/Me';
import MyBadges from 'app/pages/MyBadges';
import OpenSidePanel from 'app/pages/OpenSidePanel';
import { Receive } from 'app/pages/Receive';
import Settings from 'app/pages/Settings';
import Unlock from 'app/pages/Unlock';
import Welcome from 'app/pages/Welcome';
import { ARCADE_COINS_PATH } from 'lib/arcade';
import { isSwapEnabled } from 'lib/feature-flags';
import { isMidenNameSupported } from 'lib/miden/name/config';
import { hasTelemetryChoice } from 'lib/settings/helpers';
import { AppKitProvider } from 'lib/walletconnect/appkit';
import * as Woozie from 'lib/woozie';
import { CommandBridge } from 'screens/command/bridge/CommandBridge';
import { ADDRESS_BOOK_PATH } from 'screens/contacts/contact-paths';
import { ContactDetailPage } from 'screens/contacts/ContactDetailPage';
import { NewContactPage } from 'screens/contacts/NewContactPage';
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
import MidenNameClaim from 'screens/miden-name/MidenNameClaim';
import MidenNameStatus from 'screens/miden-name/MidenNameStatus';
import { NearIntentsDepositPage } from 'screens/near-intents-flow/NearIntentsDepositPage';
import { ReviewTransaction } from 'screens/send-flow/ReviewTransaction';
import { SendFlow } from 'screens/send-flow/SendManager';
import { SwapFlow } from 'screens/swap-flow/SwapManager';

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
import type { RouteContext } from './PageRouter';
import { resolveRootView } from './root-view';
import { HistoryDetails } from './templates/history/HistoryDetails';

type RouteFactory = Woozie.Router.ResolveResult<RouteContext>;

function withSidebarWalletConnect(ctx: RouteContext, content: React.ReactElement) {
  return ctx.sidePanel ? <AppKitProvider>{content}</AppKitProvider> : content;
}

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

export const secondaryRouteMap = Woozie.Router.createMap<RouteContext>([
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
  [
    '/history/:programId?',
    onlyReady(({ programId }) => (
      <TabLayout>
        <AllHistory programId={programId} />
      </TabLayout>
    ))
  ],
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
    onlyReady(({ chainId, lockId }, ctx) => (
      <FullScreenPage key={`recover-funds-${chainId ?? ''}-${lockId ?? ''}`} entrance="slide">
        {withSidebarWalletConnect(ctx, <RecoverLockedFundsLock chainId={chainId} lockId={lockId} />)}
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
    onlyReady(({ tabSlug }, ctx) => (
      <FullScreenPage key="settings" entrance="slide">
        {tabSlug === 'recover-funds'
          ? withSidebarWalletConnect(ctx, <Settings tabSlug={tabSlug} />)
          : <Settings tabSlug={tabSlug} />}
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
          {withSidebarWalletConnect(ctx, <BridgeDeposit />)}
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
        <FullScreenPage key={`history-details-${transactionId}`} entrance="slide">
          {withSidebarWalletConnect(ctx, <HistoryDetails key={transactionId} transactionId={transactionId!} />)}
        </FullScreenPage>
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
    onlyReady(({ tokenId }) => (
      <FullScreenPage key={`token-detail-${tokenId}`}>
        <TokenDetail tokenId={tokenId!} />
      </FullScreenPage>
    ))
  ],
  [
    // Full-screen review page — registered before /send (earn convention).
    // The send form hands off here via query params; see send-flow/send-draft.ts.
    '/send/review',
    onlyReady((_params, ctx) =>
      ctx.command ? (
        <ReviewTransaction />
      ) : (
        <FullScreenPage>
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
  // Miden Name: the status page first, so that `/miden-name` does not take its path.
  // The claim form navigates here with Replace, so Back from the status page skips the form.
  [
    '/miden-name/status/:txId',
    onlyReady(({ txId }) =>
      isMidenNameSupported() ? (
        <FullScreenPage key={`miden-name-status-${txId}`}>
          <MidenNameStatus txId={txId!} />
        </FullScreenPage>
      ) : (
        <Woozie.Redirect to="/" />
      )
    )
  ],
  [
    '/miden-name',
    onlyReady(() =>
      isMidenNameSupported() ? (
        <FullScreenPage entrance="slide">
          <MidenNameClaim />
        </FullScreenPage>
      ) : (
        <Woozie.Redirect to="/" />
      )
    )
  ],
  ['*', () => <Woozie.Redirect to="/" />]
]);

function onlyReady(factory: RouteFactory): RouteFactory {
  return (params, ctx) => (ctx.ready ? factory(params, ctx) : Woozie.Router.SKIP);
}
