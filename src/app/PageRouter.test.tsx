/**
 * app/PageRouter — the Woozie route table + the top-level <PageRouter/>.
 *
 * The real `Woozie.Router` (createMap/resolve/SKIP) drives resolution so every
 * route factory and the `onlyReady` guard execute for real; only `useLocation`
 * (pathname + trigger), `HistoryAction`, `resetHistoryPosition` and `Redirect`
 * are stubbed so a test can drive any pathname/ctx combination. Every screen,
 * layout, page and env/miden hook the router pulls in is replaced with a tiny
 * identifiable stub, keeping this a pure routing unit test.
 *
 * Top-level view selection now flows through `resolveRootView(ctx)` (locked →
 * `unlock`, un-hydrated → `loading`, un-ready → `welcome`, ready but finishing
 * onboarding → `loading`, else → `app`). The
 * catch-all `*` route (registered BEFORE `/` and every ready-only route) is the
 * one that renders Unlock / RootSuspenseFallback / Welcome and only SKIPs — so a
 * specific route runs — when `resolveRootView` returns `app`. `root-view` is a
 * partial mock: it delegates to the real helper for the ctx-driven tests, and a
 * couple of tests override it with `mockReturnValueOnce` to reach branches that
 * are otherwise structurally unreachable:
 *   - the `/` route's `unlock` / `loading` / `: <Welcome/>` arms, and
 *   - `onlyReady`'s `SKIP` arm,
 * because whenever `resolveRootView` is `app` (the only value that lets those
 * factories run) `ctx.ready` is already true and `ctx` never resolves to
 * anything but `app`. They exist as defense-in-depth; the overrides document and
 * cover that defensive fallback behaviour.
 */

import React from 'react';

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

import { WalletSurfaceGate } from 'app/pages/WalletStorageRecovery';
import { backgroundLockPending } from 'lib/lock-up/background-lock';
import { useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import { setMidenNameDeployment } from 'lib/miden/name/deployment';
import { TESTNET_MIDEN_NAME_DEPLOYMENT } from 'lib/miden/name/test-support/deployment';
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';
import * as FeatureAvailability from 'lib/remote-config/use-feature-availability';
import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';
import * as Woozie from 'lib/woozie';

import { ONBOARDING_FINISH_BUDGET_MS, markOnboardingFinishing } from './onboarding-finish';
import PageRouter from './PageRouter';
import { resolveRootView } from './root-view';

// ---------------------------------------------------------------------------
// Mutable mock state (prefixed `mock*` so the jest hoister lets factories close
// over them). Each render reads pathname/trigger/env/miden from these objects.
// ---------------------------------------------------------------------------
const mockLocation: { pathname: string; search: string; trigger: string | null } = {
  pathname: '/',
  search: '',
  trigger: null
};
const mockEnv = { popup: false, fullPage: false, sidePanel: false, confirmWindow: false };
var mockExtension = { value: false };
let mockAccount: { publicKey: string } | null = { publicKey: 'account-a' };
const mockRebuildWalletStorage = jest.fn();
let mockMiden = {
  ready: false,
  locked: false,
  hydrated: false,
  storageUnavailable: false,
  storageFailure: undefined as string | undefined,
  rebuildWalletStorage: mockRebuildWalletStorage
};
const mockSwapEnabled = { value: true };
const mockRewardsUiEnabled = { value: false };
const mockPerpsAvailability = {
  snapshot: { status: 'ready', network: 'mainnet', config: null, derived: null, lastFetch: null },
  canOpenPerps: false,
  closeOnly: false,
  tradeAvailable: false,
  recoveryAvailable: false,
  configResolved: true
};
const mockPredictionsAvailability = {
  snapshot: { status: 'ready', network: 'mainnet', config: null, derived: null, lastFetch: null },
  canOpenPredictions: false,
  closeOnly: false,
  tradeAvailable: false,
  recoveryAvailable: false,
  configResolved: true
};
// Whether the user has already answered the telemetry consent prompt. Read by
// the `/help-improve-wallet` route factory, which refuses to re-ask.
const mockTelemetryChoice = { made: false };
const mockSettingsProps = jest.fn();

// `lib/woozie` bundles the full history/location stack; keep the real Router so
// createMap/resolve/SKIP behave exactly as in production, and stub the four
// symbols <PageRouter/> uses that need to be driven or silenced.
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('lib/telemetry/user-visible-error', () => ({ reportUserVisibleError: jest.fn() }));

jest.mock('lib/woozie', () => ({
  __esModule: true,
  Router: { ...jest.requireActual('lib/woozie/router') },
  useLocation: () => mockLocation,
  listen: () => () => {},
  createLocationState: () => ({ historyPosition: 0, href: mockLocation.pathname }),
  navigate: jest.fn(),
  goBack: jest.fn(),
  HistoryAction: { Push: 'PUSH', Pop: 'POP', Replace: 'REPLACE' },
  resetHistoryPosition: jest.fn(),
  Redirect: ({ to }: { to: string }) => <div data-testid="redirect" data-to={to} />
}));

// Partial mock: only the consent probe is driven. A wholesale mock would strip
// `getThemeSetting`, which one of the router's transitive imports calls at module
// scope, taking the whole suite down before a single test runs.
jest.mock('lib/settings/helpers', () => ({
  ...jest.requireActual('lib/settings/helpers'),
  hasTelemetryChoice: () => mockTelemetryChoice.made
}));

// root-view: partial mock. By default `resolveRootView` delegates to the real
// helper so ctx-driven tests exercise production logic; a couple of tests
// override it per-call to reach the structurally-defensive fallback branches.
jest.mock('./root-view', () => {
  const actual = jest.requireActual('./root-view');
  return {
    __esModule: true,
    ...actual,
    resolveRootView: jest.fn(actual.resolveRootView)
  };
});
jest.mock('lib/remote-config/use-feature-availability', () => {
  const actual = jest.requireActual('lib/remote-config/use-feature-availability');
  return {
    __esModule: true,
    ...actual,
    useBridgeConfigSnapshot: jest.fn(actual.useBridgeConfigSnapshot)
  };
});

// env: `useAppEnv` reads shared state; `OpenInFullPage` is a stub screen.
jest.mock('app/env', () => ({
  useAppEnv: () => mockEnv,
  OpenInFullPage: () => <div data-testid="open-in-full-page" />
}));

jest.mock('lib/miden/front', () => ({
  useAccount: () => mockAccount,
  useMidenContext: () => mockMiden,
  useAllTokensBaseMetadata: () => ({}),
  useAllBalances: () => ({ data: undefined, isLoading: false }),
  useAllTokensRefresher: () => {}
}));
jest.mock('lib/miden/front/claimable-notes', () => ({
  useClaimableNotes: () => ({ data: undefined, isLoading: false })
}));
jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  isExtension: () => mockExtension?.value ?? false
}));
jest.mock('lib/store', () => ({
  useWalletStore: (select: (state: { currentAccount: { publicKey: string } | null }) => unknown) =>
    select({ currentAccount: mockAccount })
}));
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  getEffectiveNetworkName: () => 'testnet',
  getEffectiveRpcUrl: () => 'https://rpc.test',
  subscribeEffectiveEndpoints: () => () => {},
  getActiveOverride: () => null,
  hasCustomEndpointOverride: () => false
}));

jest.mock('app/templates/SeedBackupGate', () => ({
  SeedBackupGate: ({ children }: React.PropsWithChildren) => <>{children}</>
}));

jest.mock('react-i18next', () => ({
  ...jest.requireActual('react-i18next'),
  useTranslation: () => ({
    t: (key: string, values?: Record<string, number>) => (values ? `${key} ${Object.values(values).join(' ')}` : key)
  })
}));

// App-lifecycle telemetry (`open` / `return`) is a leaf concern here and has its
// own suite; stub it so it cannot disturb the `resolveRootView` call-order
// assertions below, while still letting us assert PageRouter feeds it the ctx.
const mockUseAppLifecycleTelemetry = jest.fn();
jest.mock('app/hooks/useAppLifecycleTelemetry', () => ({
  useAppLifecycleTelemetry: (ctx: unknown) => mockUseAppLifecycleTelemetry(ctx)
}));
jest.mock('app/hooks/useHasUnreadActivity', () => ({
  useHasUnreadActivity: () => false
}));
jest.mock('screens/alerts/AlertsRuntimeBridge', () => ({
  AlertsRuntimeBridge: () => null
}));
jest.mock('screens/alerts/AlertsHub', () => ({
  AlertsHub: () => <div data-testid="alerts-hub" />
}));

// The loading spinner shown during MV3 cold-start (before hydration), or while the finishing mark holds a new wallet.
jest.mock('app/a11y/RootSuspenseFallback', () => ({
  __esModule: true,
  default: ({ 'data-testid': testId }: { 'data-testid'?: string }) => (
    <div data-testid={testId === 'wallet-pages-parked' ? testId : 'root-suspense-fallback'} />
  )
}));

// Layouts render their children so the wrapped page stays assertable.
jest.mock('app/layouts/FullScreenPage', () => ({
  __esModule: true,
  defaultPageEntrance: () => 'fade',
  default: ({ children, entrance }: { children?: React.ReactNode; entrance?: string }) => (
    <div data-testid="full-screen-page" data-entrance={entrance}>
      {children}
    </div>
  )
}));
jest.mock('app/layouts/TabLayout', () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => <div data-testid="tab-layout">{children}</div>
}));

// Leaf screens — identifiable stubs, echoing any route params they receive.
jest.mock('components/NetworkModeBanner', () => ({
  NetworkModeBanner: () => <div data-testid="network-mode-banner" />
}));
jest.mock('components/MainnetCountdownBanner', () => ({
  MainnetCountdownBanner: () => <div data-testid="mainnet-countdown-banner" />
}));
jest.mock('app/pages/Explore', () => ({ __esModule: true, default: () => <div data-testid="explore" /> }));
jest.mock('screens/command/CommandPortfolio', () => ({
  CommandPortfolio: ({ prompts, recentActions }: { prompts: React.ReactNode; recentActions: React.ReactNode }) => (
    <div data-testid="command-portfolio">
      {prompts}
      {recentActions}
    </div>
  )
}));
jest.mock('screens/command/CommandRecentActions', () => ({
  CommandRecentActions: ({ scope }: { scope: { accountId: string } }) => (
    <div data-testid="command-recent-actions" data-account-id={scope.accountId} />
  )
}));
jest.mock('screens/command/bridge/CommandBridge', () => ({
  CommandBridge: () => <div data-testid="command-bridge" />
}));
jest.mock('screens/command/CommandHomePrompts', () => ({
  CommandHomePrompts: () => <div data-testid="command-notices" />
}));
jest.mock('app/pages/Earn', () => ({ __esModule: true, default: () => <div data-testid="earn-page" /> }));
jest.mock('app/pages/Me', () => ({ __esModule: true, default: () => <div data-testid="me" /> }));
jest.mock('app/pages/MyBadges', () => ({ __esModule: true, default: () => <div data-testid="my-badges" /> }));
jest.mock('app/pages/Rewards', () => ({
  __esModule: true,
  default: ({ tab }: { tab?: string }) => <div data-testid="rewards-page" data-tab={tab ?? 'overview'} />
}));
jest.mock('app/pages/OpenSidePanel', () => ({
  __esModule: true,
  default: () => <div data-testid="open-side-panel" />
}));
jest.mock('app/pages/HelpImproveWallet', () => ({
  __esModule: true,
  default: () => <div data-testid="help-improve-wallet" />
}));
jest.mock('app/pages/Receive', () => ({ Receive: () => <div data-testid="receive" /> }));
jest.mock('app/pages/BridgeDeposit', () => ({
  __esModule: true,
  default: () => <div data-testid="bridge-deposit" />
}));
jest.mock('app/pages/Settings', () => ({
  __esModule: true,
  default: (props: { tabSlug?: string; rootScrollTop?: React.MutableRefObject<number> }) => {
    mockSettingsProps(props);
    return <div data-testid="settings" data-tab-slug={props.tabSlug ?? ''} />;
  }
}));
const mockRetireLockoutRecord = jest.fn();
jest.mock('app/pages/Unlock', () => {
  const R = require('react');
  return {
    __esModule: true,
    default: () => <div data-testid="unlock" />,
    retireLockoutRecord: () => mockRetireLockoutRecord(),
    // The hook's contract, against the stubbed retire: once the wallet is ready, retire the record.
    useRetireLockoutOnReady: (ready: boolean) =>
      R.useEffect(() => {
        if (ready) mockRetireLockoutRecord();
      }, [ready])
  };
});
jest.mock('app/pages/Welcome', () => ({ __esModule: true, default: () => <div data-testid="welcome" /> }));

jest.mock('screens/developer-settings/DeveloperSettings', () => ({
  __esModule: true,
  default: ({ readOnly }: { readOnly?: boolean }) => (
    <div data-testid="developer-settings" data-read-only={String(!!readOnly)} />
  )
}));
jest.mock('screens/borrow-flow/OpenAmount', () => ({ OpenAmount: () => <div data-testid="borrow-new" /> }));
jest.mock('screens/borrow-flow/OpenReview', () => ({ OpenReview: () => <div data-testid="borrow-review" /> }));
jest.mock('screens/borrow-flow/LoanPage', () => ({
  LoanPage: ({ loanId }: { loanId: string }) => <div data-testid="borrow-loan" data-loan-id={loanId} />
}));
jest.mock('screens/borrow-flow/LoanAction', () => ({
  LoanAction: ({ loanId, kind }: { loanId: string; kind: string }) => (
    <div data-testid="borrow-action" data-loan-id={loanId} data-kind={kind} />
  )
}));
jest.mock('screens/earn-flow/EarnDepositAmount', () => ({
  __esModule: true,
  default: ({ vaultId }: { vaultId?: string }) => <div data-testid="earn-deposit-amount" data-vault-id={vaultId} />
}));
jest.mock('screens/earn-flow/EarnDepositReview', () => ({
  __esModule: true,
  default: ({ vaultId }: { vaultId?: string }) => <div data-testid="earn-deposit-review" data-vault-id={vaultId} />
}));
jest.mock('screens/earn-flow/EarnPositionDetail', () => ({
  __esModule: true,
  default: ({ positionId }: { positionId?: string }) => (
    <div data-testid="earn-position-detail" data-position-id={positionId} />
  )
}));
jest.mock('screens/earn-flow/EarnWithdrawStatus', () => ({
  __esModule: true,
  default: ({ txId }: { txId?: string }) => <div data-testid="earn-withdraw-status" data-tx-id={txId} />
}));
jest.mock('screens/earn-flow/EarnWithdrawReview', () => ({
  __esModule: true,
  default: ({ positionId }: { positionId?: string }) => (
    <div data-testid="earn-withdraw-review" data-position-id={positionId} />
  )
}));
jest.mock('screens/earn-flow/EarnPositions', () => ({
  __esModule: true,
  default: () => <div data-testid="earn-positions" />
}));
jest.mock('screens/earn-flow/EarnVaultDetail', () => ({
  __esModule: true,
  default: ({ vaultId }: { vaultId?: string }) => <div data-testid="earn-vault-detail" data-vault-id={vaultId} />
}));
jest.mock('screens/generating-transaction/GeneratingTransaction', () => ({
  GeneratingTransactionPage: ({ txId, keepOpen }: { txId?: string; keepOpen?: boolean }) => (
    <div data-testid="generating-transaction" data-tx-id={txId} data-keep-open={String(!!keepOpen)} />
  )
}));
let mockNextNameMount = 0;
jest.mock('screens/miden-name/MidenNameClaim', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  const MockMidenNameClaim = () => {
    const [mount] = ReactActual.useState(() => ++mockNextNameMount);
    return <div data-testid="miden-name-claim" data-mount={mount} />;
  };
  return { __esModule: true, default: MockMidenNameClaim };
});
jest.mock('screens/miden-name/MidenNameStatus', () => {
  const ReactActual = jest.requireActual<typeof import('react')>('react');
  const MockMidenNameStatus = ({ txId }: { txId: string }) => {
    const [mount] = ReactActual.useState(() => ++mockNextNameMount);
    return <div data-testid="miden-name-status" data-mount={mount} data-tx-id={txId} />;
  };
  return { __esModule: true, default: MockMidenNameStatus };
});
jest.mock('screens/send-flow/ReviewTransaction', () => ({
  ReviewTransaction: () => <div data-testid="review-transaction" />
}));
jest.mock('screens/send-flow/SendManager', () => ({
  SendFlow: ({ isLoading }: { isLoading?: boolean }) => (
    <div data-testid="send-flow" data-is-loading={String(!!isLoading)} />
  )
}));
jest.mock('screens/swap-flow/SwapManager', () => ({ SwapFlow: () => <div data-testid="swap-flow" /> }));

// Swap is disabled on iOS; toggle the flag to assert `/swap` renders vs redirects.
jest.mock('lib/feature-flags', () => ({
  isSwapEnabled: () => mockSwapEnabled.value,
  isRewardsUiEnabled: () => mockRewardsUiEnabled.value
}));
jest.mock('lib/perps/use-perps-availability', () => ({
  usePerpsAvailability: () => mockPerpsAvailability
}));
jest.mock('lib/perps/use-perps-exposure-bootstrap', () => ({
  usePerpsExposureBootstrap: jest.fn()
}));
const mockUsePerpsTransferReconciler = jest.fn();
jest.mock('lib/perps/use-perps-transfer-reconciler', () => ({
  usePerpsTransferReconciler: (...args: unknown[]) => mockUsePerpsTransferReconciler(...args)
}));
const mockPerpsRuntimeProvider = jest.fn();
jest.mock('screens/perps/usePerpsRuntime', () => ({
  PerpsRuntimeProvider: ({
    children,
    ...props
  }: {
    children: React.ReactNode;
    active?: boolean;
    skipTransferReconcile?: boolean;
  }) => {
    mockPerpsRuntimeProvider(props);
    return <>{children}</>;
  }
}));
jest.mock('lib/markets/hooks', () => ({
  useMarketsCatalog: () => ({
    spotRows: [],
    perpsMarkets: [],
    predictionMarkets: [],
    perpsAvailable: false,
    predictionsAvailable: false,
    isLoading: false,
    refresh: async () => {}
  }),
  useMarketsPublicFeeds: () => {},
  useEnsurePublicMarketQuotes: () => {}
}));
jest.mock('screens/markets/MarketsRoot', () => ({
  MarketsRoot: ({ initialLens, routePath }: { initialLens?: string; routePath?: string }) => (
    <div data-testid="markets-root" data-initial-lens={initialLens ?? 'omitted'} data-route-path={routePath ?? ''} />
  )
}));
jest.mock('screens/perps/PerpsRoot', () => ({ PerpsRoot: () => <div data-testid="perps-root" /> }));
jest.mock('screens/perps/PerpsMarketDetail', () => ({
  PerpsMarketDetail: ({ coin }: { coin: string }) => <div data-testid="perps-market" data-coin={coin} />
}));
jest.mock('screens/perps/PerpsOrderEntry', () => ({
  PerpsOrderEntry: ({ coin }: { coin: string }) => <div data-testid="perps-trade" data-coin={coin} />
}));
jest.mock('screens/perps/PerpsPositionDetail', () => ({
  PerpsPositionDetail: ({ coin }: { coin: string }) => <div data-testid="perps-position" data-coin={coin} />
}));
jest.mock('screens/perps/PerpsDeposit', () => ({ PerpsDeposit: () => <div data-testid="perps-deposit" /> }));
jest.mock('screens/perps/PerpsWithdraw', () => ({ PerpsWithdraw: () => <div data-testid="perps-withdraw" /> }));
jest.mock('screens/perps/PerpsHistory', () => ({ PerpsHistory: () => <div data-testid="perps-history" /> }));
jest.mock('screens/perps/PerpsRecovery', () => ({ PerpsRecovery: () => <div data-testid="perps-recovery" /> }));
jest.mock('screens/red-packets/RedPacketsScreen', () => ({
  RedPacketsScreen: () => <div data-testid="red-packets-screen" />
}));
jest.mock('screens/red-packets/CreateRedPacketScreen', () => ({
  CreateRedPacketScreen: () => <div data-testid="create-red-packet-screen" />
}));
jest.mock('screens/red-packets/ClaimRedPacketScreen', () => ({
  ClaimRedPacketScreen: () => <div data-testid="claim-red-packet-screen" />
}));
jest.mock('lib/predictions/use-predictions-availability', () => ({
  usePredictionsAvailability: () => mockPredictionsAvailability
}));
jest.mock('lib/predictions/use-predictions-exposure-bootstrap', () => ({
  usePredictionsExposureBootstrap: jest.fn()
}));
const mockUsePredictionsTransferReconciler = jest.fn();
jest.mock('lib/predictions/use-predictions-transfer-reconciler', () => ({
  usePredictionsTransferReconciler: (...args: unknown[]) => mockUsePredictionsTransferReconciler(...args)
}));
jest.mock('screens/predictions/PredictionsRoot', () => ({
  PredictionsRoot: () => <div data-testid="predictions-root" />
}));
jest.mock('screens/predictions/PredictionsEventDetail', () => ({
  PredictionsEventDetail: ({ eventId }: { eventId: number }) => (
    <div data-testid="predictions-event" data-event-id={String(eventId)} />
  )
}));
jest.mock('screens/predictions/PredictionsOrderEntry', () => ({
  PredictionsOrderEntry: ({ outcomeId }: { outcomeId: number }) => (
    <div data-testid="predictions-trade" data-outcome-id={String(outcomeId)} />
  )
}));
jest.mock('screens/predictions/PredictionsPositionDetail', () => ({
  PredictionsPositionDetail: ({ encoding }: { encoding: number }) => (
    <div data-testid="predictions-position" data-encoding={String(encoding)} />
  )
}));
jest.mock('screens/predictions/PredictionsDeposit', () => ({
  PredictionsDeposit: () => <div data-testid="predictions-deposit" />
}));
jest.mock('screens/predictions/PredictionsWithdraw', () => ({
  PredictionsWithdraw: () => <div data-testid="predictions-withdraw" />
}));
jest.mock('screens/predictions/PredictionsHistory', () => ({
  PredictionsHistory: () => <div data-testid="predictions-history" />
}));
jest.mock('screens/predictions/PredictionsRecovery', () => ({
  PredictionsRecovery: () => <div data-testid="predictions-recovery" />
}));

jest.mock('./pages/AllHistory', () => ({
  __esModule: true,
  default: ({ programId }: { programId?: string | null }) => (
    <div data-testid="all-history" data-program-id={programId ?? ''} />
  )
}));
jest.mock('./pages/Browser', () => ({ __esModule: true, default: () => <div data-testid="browser" /> }));
jest.mock('./pages/ArcadePage', () => ({
  ArcadePage: () => <div data-testid="arcade-coins" />
}));
jest.mock('./pages/ForgotPassword/ForgotPassword', () => ({
  __esModule: true,
  default: () => <div data-testid="forgot-password" />
}));
jest.mock('./pages/ForgotPassword/ForgotPasswordInfo', () => ({
  __esModule: true,
  default: () => <div data-testid="forgot-password-info" />
}));
jest.mock('./pages/ResetRequired', () => ({ __esModule: true, default: () => <div data-testid="reset-required" /> }));
jest.mock('./pages/TokenDetail', () => {
  const ReactActual = jest.requireActual('react') as typeof import('react');
  const MockTokenDetail = ({ tokenId }: { tokenId?: string }) => {
    const [initialTokenId] = ReactActual.useState(tokenId);
    return <div data-testid="token-detail" data-token-id={tokenId} data-initial-token-id={initialTokenId} />;
  };
  return {
    __esModule: true,
    default: MockTokenDetail
  };
});
jest.mock('./templates/history/HistoryDetails', () => ({
  HistoryDetails: ({ transactionId }: { transactionId?: string }) => (
    <div data-testid="history-details" data-transaction-id={transactionId} />
  )
}));

jest.mock('./pages/ActivityGroup', () => ({
  ActivityGroupPage: ({ kind, id }: { kind?: string; id?: string }) => (
    <div data-testid="activity-group" data-kind={kind} data-id={id} />
  )
}));
jest.mock('screens/contacts/ContactDetailPage', () => ({
  ContactDetailPage: ({ address }: { address: string }) => <div data-testid="contact-detail" data-address={address} />
}));
jest.mock('./pages/RecoverLockedFundsLock', () => ({
  __esModule: true,
  default: ({ chainId, lockId }: { chainId?: string; lockId?: string }) => (
    <div data-testid="recover-funds-lock" data-chain-id={chainId} data-lock-id={lockId} />
  )
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
type Ctx = {
  ready?: boolean;
  locked?: boolean;
  hydrated?: boolean;
  storageUnavailable?: boolean;
  popup?: boolean;
  fullPage?: boolean;
  sidePanel?: boolean;
  confirmWindow?: boolean;
};

function renderAt(pathname: string, ctx: Ctx = {}, trigger: string | null = null, page = <PageRouter />) {
  const qIdx = pathname.indexOf('?');
  mockLocation.pathname = qIdx >= 0 ? pathname.slice(0, qIdx) : pathname;
  mockLocation.search = qIdx >= 0 ? pathname.slice(qIdx) : '';
  mockLocation.trigger = trigger;
  mockEnv.popup = ctx.popup ?? false;
  mockEnv.fullPage = ctx.fullPage ?? false;
  mockEnv.sidePanel = ctx.sidePanel ?? false;
  mockEnv.confirmWindow = ctx.confirmWindow ?? false;
  mockMiden.ready = ctx.ready ?? false;
  mockMiden.locked = ctx.locked ?? false;
  mockMiden.hydrated = ctx.hydrated ?? false;
  mockMiden.storageUnavailable = ctx.storageUnavailable ?? false;
  mockMiden.storageFailure = ctx.storageUnavailable ? 'original-failure' : undefined;
  return render(page);
}

describe('Command routing', () => {
  it('mounts the real Command dashboard slot without a hidden Explore page', () => {
    mockExtension.value = true;
    renderAt('/', { ...ready, fullPage: true });
    expect(screen.getByTestId('command-portfolio')).toBeInTheDocument();
    expect(screen.getByTestId('command-recent-actions')).toHaveAttribute('data-account-id', 'account-a');
    expect(screen.getByTestId('command-notices')).toBeInTheDocument();
    expect(screen.queryByTestId('explore')).not.toBeInTheDocument();
  });
  afterEach(() => act(() => backgroundLockPending.set(false)));

  it('renders one shell and just the active controller for an extension FullPage', () => {
    mockExtension.value = true;
    renderAt('/send', { ...ready, fullPage: true });
    expect(screen.getByTestId('command-shell')).toBeInTheDocument();
    expect(screen.getByTestId('send-flow')).toBeInTheDocument();
    expect(screen.queryByTestId('tab-layout')).not.toBeInTheDocument();
    expect(screen.queryByTestId('swap-flow')).not.toBeInTheDocument();
  });

  it.each([
    ['/receive', 'receive'],
    ['/swap', 'swap-flow'],
    ['/send/review', 'review-transaction'],
    ['/earn', 'earn-page'],
    ['/earn/positions', 'earn-positions'],
    ['/earn/vaults/v1/deposit', 'earn-deposit-amount'],
    ['/earn/positions/p1/withdraw/review', 'earn-withdraw-review'],
    ['/bridge/deposit', 'command-bridge'],
    ['/history', 'all-history']
  ])('renders only the active %s controller in the Command workbench', (path, id) => {
    mockExtension.value = true;
    renderAt(path, { ...ready, fullPage: true });
    expect(screen.getByTestId(id)).toBeInTheDocument();
    expect(screen.getByTestId('command-workbench')).toBeInTheDocument();
    expect(screen.queryByTestId('tab-layout')).not.toBeInTheDocument();
    expect(screen.queryByTestId('full-screen-page')).not.toBeInTheDocument();
  });

  it.each([
    ['/rewards', '/me'],
    ['/rewards/quests', '/me'],
    ['/rewards/badges', '/me/badges']
  ])('redirects fullscreen Command %s to %s while Rewards UI is disabled', (path, target) => {
    mockExtension.value = true;
    renderAt(path, { ...ready, fullPage: true });
    expect(screen.getByTestId('redirect')).toHaveAttribute('data-to', target);
    expect(screen.queryByTestId('rewards-page')).not.toBeInTheDocument();
    expect(screen.queryByTestId('command-workbench')).not.toBeInTheDocument();
  });

  it.each(['/rewards', '/rewards/quests'])(
    'renders only the active %s controller in the Command workbench when Rewards UI is enabled',
    path => {
      mockExtension.value = true;
      mockRewardsUiEnabled.value = true;
      renderAt(path, { ...ready, fullPage: true });
      expect(screen.getByTestId('rewards-page')).toBeInTheDocument();
      expect(screen.getByTestId('command-workbench')).toBeInTheDocument();
      expect(screen.queryByTestId('tab-layout')).not.toBeInTheDocument();
      expect(screen.queryByTestId('full-screen-page')).not.toBeInTheDocument();
    }
  );

  it('opens a pending-deposit link on the Deposit flow, not on the Command bridge', () => {
    mockExtension.value = true;
    renderAt('/bridge/deposit?pending=dep-1', { ...ready, fullPage: true });
    expect(screen.getByTestId('bridge-deposit')).toBeInTheDocument();
    expect(screen.getByTestId('full-screen-page')).toBeInTheDocument();
    expect(screen.queryByTestId('command-bridge')).not.toBeInTheDocument();
    expect(screen.queryByTestId('command-shell')).not.toBeInTheDocument();
  });

  it('keeps the Command bridge for a deposit link whose query names no pending deposit', () => {
    mockExtension.value = true;
    renderAt('/bridge/deposit?source=home', { ...ready, fullPage: true });
    expect(screen.getByTestId('command-bridge')).toBeInTheDocument();
    expect(screen.getByTestId('command-shell')).toBeInTheDocument();
  });

  it.each([
    '/send/review',
    '/generating-transaction/tx1',
    '/earn/withdraw-status/tx2',
    '/history-details/tx3',
    '/history/prog-1'
  ])('keeps registered deep link %s in the Command workbench', path => {
    mockExtension.value = true;
    renderAt(path, { ...ready, fullPage: true });
    expect(screen.getByTestId('command-shell')).toBeInTheDocument();
    expect(screen.queryByTestId('tab-layout')).not.toBeInTheDocument();
  });

  it.each([
    ['locked', { ready: true, hydrated: true, fullPage: true, locked: true }],
    ['unhydrated', { ready: true, hydrated: false, fullPage: true }],
    ['not ready', { ready: false, hydrated: true, fullPage: true }],
    ['popup', { ready: true, hydrated: true, popup: true }],
    ['native', { ready: true, hydrated: true, fullPage: true }],
    ['confirmation', { ready: true, hydrated: true, fullPage: true, confirmWindow: true }]
  ])('does not mount Command when %s', (_case, ctx) => {
    mockExtension.value = _case !== 'native';
    renderAt('/bridge/deposit', ctx);
    expect(screen.queryByTestId('command-shell')).not.toBeInTheDocument();
    expect(screen.queryByTestId('command-bridge')).not.toBeInTheDocument();
    expect(Boolean(screen.queryByTestId('bridge-deposit'))).toBe(ctx.ready && ctx.hydrated && !('locked' in ctx));
  });

  it('defers Command until the onboarding finishing hold releases', () => {
    mockExtension.value = true;
    const mark = markOnboardingFinishing();
    try {
      renderAt('/send', { ...ready, fullPage: true });
      expect(screen.queryByTestId('command-shell')).not.toBeInTheDocument();
      expect(screen.getByTestId('root-suspense-fallback')).toBeInTheDocument();
    } finally {
      act(() => mark.release());
    }
    expect(screen.getByTestId('command-shell')).toBeInTheDocument();
  });

  it('unmounts the shell on background lock then mounts a fresh shell after unlock', () => {
    mockExtension.value = true;
    const view = renderAt('/send', { ...ready, fullPage: true });
    const shell = screen.getByTestId('command-shell');
    act(() => backgroundLockPending.set(true));
    expect(shell).not.toBeInTheDocument();
    act(() => backgroundLockPending.set(false));
    view.rerender(<PageRouter />);
    expect(screen.getByTestId('command-shell')).not.toBe(shell);
  });

  it('removes Command immediately when background lock is pending', () => {
    mockExtension.value = true;
    act(() => backgroundLockPending.set(true));
    renderAt('/send', { ...ready, fullPage: true });
    expect(screen.queryByTestId('command-shell')).not.toBeInTheDocument();
  });

  it('routes the recovery list to the original Settings page even in an eligible fullscreen tab', () => {
    mockExtension.value = true;
    renderAt('/settings/recover-funds', { ...ready, fullPage: true });
    expect(screen.getByTestId('settings')).toHaveAttribute('data-tab-slug', 'recover-funds');
    expect(screen.queryByTestId('command-shell')).not.toBeInTheDocument();
  });

  it('keeps the recovery list behind unlock in a fullscreen tab', () => {
    mockExtension.value = true;
    renderAt('/settings/recover-funds', { ...ready, fullPage: true, locked: true });
    expect(screen.getByTestId('unlock')).toBeInTheDocument();
    expect(screen.queryByTestId('settings')).not.toBeInTheDocument();
  });

  it.each(['/settings/general', '/me', '/browser', '/activity/group/swap'])('leaves %s in legacy', path => {
    mockExtension.value = true;
    renderAt(path, { ...ready, fullPage: true });
    expect(screen.queryByTestId('command-shell')).not.toBeInTheDocument();
  });
});

describe('background lock cover', () => {
  afterEach(() => act(() => backgroundLockPending.set(false)));

  it('parks the wallet pages while a background lock is pending', () => {
    act(() => backgroundLockPending.set(true));
    renderAt('/', ready);
    expect(screen.getByTestId('wallet-pages-parked')).toBeInTheDocument();
    expect(screen.queryByTestId('explore')).not.toBeInTheDocument();
  });

  it('does not cover a wallet that is not ready', () => {
    act(() => backgroundLockPending.set(true));
    renderAt('/', { ready: false, locked: false, hydrated: true });
    expect(screen.queryByTestId('wallet-pages-parked')).not.toBeInTheDocument();
  });
});

// A fully booted wallet: unlocked, ready, and hydrated → resolveRootView `app`,
// which is the only ctx that lets a specific `/`-or-deeper route resolve.
const ready: Ctx = { ready: true, locked: false, hydrated: true };

const resetHistoryPositionMock = Woozie.resetHistoryPosition as unknown as jest.Mock;
const resolveRootViewMock = resolveRootView as unknown as jest.Mock;
const realResolveRootView = jest.requireActual('./root-view').resolveRootView;
const scrollToMock = jest.fn();

beforeEach(() => {
  jest.clearAllMocks();
  // mockReset wipes both the call log and any leftover `*Once` queue, then we
  // re-point the default implementation back at the real helper.
  resolveRootViewMock.mockReset();
  resolveRootViewMock.mockImplementation(realResolveRootView);
  window.scrollTo = scrollToMock as unknown as typeof window.scrollTo;
  mockSwapEnabled.value = true;
  mockRewardsUiEnabled.value = false;
  mockExtension.value = false;
  mockTelemetryChoice.made = false;
  act(() => backgroundLockPending.set(false));
});

describe('wallet storage recovery', () => {
  const RoutedWallet = () => (
    <WalletSurfaceGate>
      <PageRouter />
    </WalletSurfaceGate>
  );

  it('replaces an open wallet until the user rebuilds and storage is verified', async () => {
    const { rerender } = renderAt('/', ready, null, <RoutedWallet />);
    expect(screen.getByTestId('explore')).toBeInTheDocument();

    mockMiden.storageUnavailable = true;
    rerender(<RoutedWallet />);

    expect(screen.getByRole('heading', { name: 'storageRecoveryTitle' })).toHaveFocus();
    expect(screen.queryByTestId('explore')).not.toBeInTheDocument();
    expect(screen.queryByTestId('mainnet-countdown-banner')).not.toBeInTheDocument();
    expect(mockRebuildWalletStorage).not.toHaveBeenCalled();

    let finish = () => {};
    mockRebuildWalletStorage.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = () => resolve({ verifiedAccounts: 1, expectedAccounts: 1, verifiedNotes: 2, expectedNotes: 2 });
        })
    );

    const rebuild = screen.getByRole('button', { name: 'storageRecoveryRebuild' });
    fireEvent.click(rebuild);
    expect(rebuild).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('storageRecoveryWorking');
    expect(mockRebuildWalletStorage).toHaveBeenCalledTimes(1);

    await act(async () => finish());
    expect(screen.getByRole('status')).toHaveTextContent('storageRecoveryProgress 1 1 2 2');

    mockMiden.storageUnavailable = false;
    rerender(<RoutedWallet />);
    expect(screen.getByRole('heading', { name: 'storageRecoveryVerified' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'continue' }));
    expect(screen.getByTestId('explore')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'storageRecoveryTitle' })).not.toBeInTheDocument();
  });

  it('returns to the wallet after a verified recovery is interrupted by lock and healthy unlock', async () => {
    mockRebuildWalletStorage.mockResolvedValueOnce({
      verifiedAccounts: 1,
      expectedAccounts: 1,
      verifiedNotes: 1,
      expectedNotes: 1
    });
    const { rerender } = renderAt('/', { ...ready, storageUnavailable: true }, null, <RoutedWallet />);
    fireEvent.click(screen.getByRole('button', { name: 'storageRecoveryRebuild' }));
    await screen.findByRole('heading', { name: 'storageRecoveryVerified' });

    mockMiden = { ...mockMiden, storageUnavailable: false, storageFailure: undefined, locked: true };
    rerender(<RoutedWallet />);
    expect(screen.getByTestId('unlock')).toBeInTheDocument();

    mockMiden = { ...mockMiden, locked: false };
    rerender(<RoutedWallet />);
    expect(screen.getByTestId('explore')).toBeInTheDocument();
    expect(mockRebuildWalletStorage).toHaveBeenCalledTimes(1);
  });

  it('keeps the verified recovery screen when a pending lock does not complete', async () => {
    mockRebuildWalletStorage.mockResolvedValueOnce({
      verifiedAccounts: 1,
      expectedAccounts: 1,
      verifiedNotes: 1,
      expectedNotes: 1
    });
    const { rerender } = renderAt('/', { ...ready, storageUnavailable: true }, null, <RoutedWallet />);
    fireEvent.click(screen.getByRole('button', { name: 'storageRecoveryRebuild' }));
    await screen.findByRole('heading', { name: 'storageRecoveryVerified' });

    mockMiden.storageUnavailable = false;
    mockMiden.storageFailure = undefined;
    rerender(<RoutedWallet />);
    act(() => backgroundLockPending.set(true));
    act(() => backgroundLockPending.set(false));

    expect(screen.getByRole('heading', { name: 'storageRecoveryVerified' })).toBeInTheDocument();
    expect(mockRebuildWalletStorage).toHaveBeenCalledTimes(1);
  });

  it('offers a new rebuild when a different storage failure follows a verified recovery', async () => {
    mockRebuildWalletStorage.mockResolvedValueOnce({
      verifiedAccounts: 1,
      expectedAccounts: 1,
      verifiedNotes: 1,
      expectedNotes: 1
    });
    const { rerender } = renderAt('/', { ...ready, storageUnavailable: true }, null, <RoutedWallet />);
    fireEvent.click(screen.getByRole('button', { name: 'storageRecoveryRebuild' }));
    await screen.findByRole('heading', { name: 'storageRecoveryVerified' });

    mockMiden.storageFailure = 'second-failure';
    rerender(<RoutedWallet />);
    expect(screen.getByRole('button', { name: 'storageRecoveryRebuild' })).toBeEnabled();
    expect(mockRebuildWalletStorage).toHaveBeenCalledTimes(1);
  });

  it('keeps a direct financial route paused when rebuilding fails', async () => {
    mockRebuildWalletStorage.mockRejectedValueOnce(new Error('verification failed'));
    renderAt('/send/review', { ...ready, storageUnavailable: true }, null, <RoutedWallet />);

    const rebuild = screen.getByRole('button', { name: 'storageRecoveryRebuild' });
    fireEvent.click(rebuild);

    expect(await screen.findByText('storageRecoveryFailed')).toBeInTheDocument();
    expect(screen.queryByTestId('review-transaction')).not.toBeInTheDocument();
    expect(rebuild).toBeEnabled();
    expect(reportUserVisibleError).toHaveBeenCalledWith('storageRecoveryFailed', 'status_screen');
  });

  it('keeps a locked wallet on the unlock screen', () => {
    renderAt('/', { ...ready, locked: true, storageUnavailable: true }, null, <RoutedWallet />);
    expect(screen.getByTestId('unlock')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'storageRecoveryTitle' })).not.toBeInTheDocument();
  });
});

describe('app/PageRouter — no network banner', () => {
  // The wallet names its test network in a banner above Home's action bar, which TabLayout draws
  // (mocked here), and on the screens that commit value (NetworkModeBanner). The router itself draws
  // no network banner.
  it('renders no banner above a routed page', () => {
    renderAt('/', { ready: true, hydrated: true });
    expect(screen.getByTestId('explore')).toBeInTheDocument();
    expect(screen.queryByTestId('network-mode-banner')).not.toBeInTheDocument();
  });

  it('renders no banner above pre-ready screens either', () => {
    renderAt('/reset-required');
    expect(screen.queryByTestId('network-mode-banner')).not.toBeInTheDocument();
  });
});

describe('app/PageRouter — mainnet countdown banner', () => {
  // The banner sits above the whole layer stack of the open wallet (so above Home's action bar), on
  // tab pages and pushed pages alike, and never over Unlock, loading or onboarding.
  it('sits above a routed tab page', () => {
    renderAt('/', ready);
    const banner = screen.getByTestId('mainnet-countdown-banner');
    expect(
      banner.compareDocumentPosition(screen.getByTestId('explore')) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it('stays above a pushed page', () => {
    renderAt('/settings/general', ready);
    expect(screen.getByTestId('mainnet-countdown-banner')).toBeInTheDocument();
  });

  it.each([
    ['locked', '/', { ready: true, locked: true, hydrated: true }],
    ['not yet hydrated', '/', { ready: true, hydrated: false }],
    ['pre-ready', '/reset-required', {}]
  ])('renders nothing while the wallet is %s', (_label, pathname, ctx) => {
    renderAt(pathname, ctx);
    expect(screen.queryByTestId('mainnet-countdown-banner')).not.toBeInTheDocument();
  });

  it('is absent while onboarding is finishing, and present once it is released', () => {
    const mark = markOnboardingFinishing();
    try {
      renderAt('/', ready);
      expect(screen.queryByTestId('mainnet-countdown-banner')).not.toBeInTheDocument();
    } finally {
      act(() => mark.release());
    }
    expect(screen.getByTestId('mainnet-countdown-banner')).toBeInTheDocument();
  });

  it.each([
    '/help-improve-wallet',
    '/finish-side-panel',
    '/forgot-password',
    '/forgot-password-info',
    '/reset-required',
    '/reset-wallet'
  ])('is absent at %s even with the wallet ready', pathname => {
    renderAt(pathname, ready);
    expect(screen.queryByTestId('mainnet-countdown-banner')).not.toBeInTheDocument();
  });
});

describe('app/PageRouter — pre-ready / special routes', () => {
  it('/finish-side-panel renders OpenSidePanel when unlocked', () => {
    renderAt('/finish-side-panel', { locked: false });
    expect(screen.getByTestId('open-side-panel')).toBeInTheDocument();
  });

  it('/finish-side-panel SKIPs to the locked catch-all (Unlock) when locked', () => {
    renderAt('/finish-side-panel', { locked: true });
    expect(screen.getByTestId('unlock')).toBeInTheDocument();
    expect(screen.queryByTestId('open-side-panel')).not.toBeInTheDocument();
  });

  // The telemetry consent prompt. Same placement rationale as
  // `/finish-side-panel`: it is reached the moment the wallet is created, and
  // creation flips the app to the wallet home, so it must render either side of
  // that flip or the user never gets to answer.
  it('/help-improve-wallet renders the prompt before the wallet reports Ready', () => {
    // The exact state the create flow navigates in: hydrated, unlocked, and
    // Ready not yet broadcast. Ahead of the `!ready` catch-all, so the prompt
    // wins over Welcome.
    renderAt('/help-improve-wallet', { ready: false, locked: false, hydrated: true });
    expect(screen.getByTestId('help-improve-wallet')).toBeInTheDocument();
    expect(screen.queryByTestId('welcome')).not.toBeInTheDocument();
  });

  it('/help-improve-wallet keeps rendering once Ready arrives', () => {
    // Ready lands while the user is still reading. The prompt must not be
    // swapped out from under them for the wallet home.
    renderAt('/help-improve-wallet', ready);
    expect(screen.getByTestId('help-improve-wallet')).toBeInTheDocument();
    expect(screen.queryByTestId('explore')).not.toBeInTheDocument();
  });

  it('/help-improve-wallet renders on a cold start, and with no wallet at all', () => {
    // Reached directly — a reopened tab, a bookmark, a hand-typed URL — before
    // the service worker has hydrated and with nothing created. The prompt only
    // reads and writes a setting, so it needs no wallet and must not sit behind
    // the hydration spinner waiting for one.
    renderAt('/help-improve-wallet', { ready: false, locked: false, hydrated: false });
    expect(screen.getByTestId('help-improve-wallet')).toBeInTheDocument();
    expect(screen.queryByTestId('root-suspense-fallback')).not.toBeInTheDocument();
  });

  it('/help-improve-wallet SKIPs to the locked catch-all (Unlock) when locked', () => {
    renderAt('/help-improve-wallet', { locked: true, ready: true, hydrated: true });
    expect(screen.getByTestId('unlock')).toBeInTheDocument();
    expect(screen.queryByTestId('help-improve-wallet')).not.toBeInTheDocument();
  });

  it('/help-improve-wallet SKIPs once a choice exists, so nobody is ever re-asked', () => {
    // The guard lives on the route, not just on the flows that navigate here, so
    // a bookmark or hand-typed URL cannot re-open a settled question either.
    mockTelemetryChoice.made = true;
    renderAt('/help-improve-wallet', ready);

    expect(screen.queryByTestId('help-improve-wallet')).not.toBeInTheDocument();
    expect(screen.getByTestId('redirect')).toHaveAttribute('data-to', '/');
  });

  it('/help-improve-wallet with a choice already made and no wallet falls through to onboarding', () => {
    mockTelemetryChoice.made = true;
    renderAt('/help-improve-wallet', { ready: false, locked: false, hydrated: true });

    expect(screen.queryByTestId('help-improve-wallet')).not.toBeInTheDocument();
    expect(screen.getByTestId('welcome')).toBeInTheDocument();
  });

  it('/reset-required renders ResetRequired', () => {
    renderAt('/reset-required');
    expect(screen.getByTestId('reset-required')).toBeInTheDocument();
  });

  it('/reset-wallet renders OpenInFullPage when not on the full page', () => {
    renderAt('/reset-wallet', { fullPage: false });
    expect(screen.getByTestId('open-in-full-page')).toBeInTheDocument();
  });

  it('/reset-wallet renders ForgotPassword on the full page', () => {
    renderAt('/reset-wallet', { fullPage: true });
    expect(screen.getByTestId('forgot-password')).toBeInTheDocument();
  });

  it('/forgot-password-info renders ForgotPasswordInfo', () => {
    renderAt('/forgot-password-info');
    expect(screen.getByTestId('forgot-password-info')).toBeInTheDocument();
  });

  it('/forgot-password renders OpenInFullPage when not ready and not full page', () => {
    renderAt('/forgot-password', { ready: false, fullPage: false });
    expect(screen.getByTestId('open-in-full-page')).toBeInTheDocument();
  });

  it('/forgot-password renders ForgotPassword when not ready and full page', () => {
    renderAt('/forgot-password', { ready: false, fullPage: true });
    expect(screen.getByTestId('forgot-password')).toBeInTheDocument();
  });

  it('/forgot-password SKIPs when ready and falls through to the final Redirect', () => {
    renderAt('/forgot-password', ready);
    const redirect = screen.getByTestId('redirect');
    expect(redirect).toBeInTheDocument();
    expect(redirect).toHaveAttribute('data-to', '/');
  });

  // The hidden dev-endpoints screen is reachable via a 7-tap gesture on the
  // Welcome logo, i.e. precisely when the wallet is NOT ready yet — so it must
  // sit ahead of the `!ready` catch-all below (like `/finish-side-panel`)
  // rather than being an `onlyReady`-guarded route, which could never resolve
  // during onboarding.
  it('/developer-settings renders DeveloperSettings inside FullScreenPage even before ready (onboarding)', () => {
    renderAt('/developer-settings', { ready: false, locked: false, hydrated: true });
    const el = screen.getByTestId('developer-settings');
    expect(screen.getByTestId('full-screen-page')).toContainElement(el);
  });

  it('/developer-settings still renders once the wallet is ready', () => {
    renderAt('/developer-settings', ready);
    expect(screen.getByTestId('developer-settings')).toBeInTheDocument();
  });

  it('/developer-settings SKIPs to the locked catch-all (Unlock) when locked', () => {
    renderAt('/developer-settings', { locked: true, ready: true, hydrated: true });
    expect(screen.getByTestId('unlock')).toBeInTheDocument();
    expect(screen.queryByTestId('developer-settings')).not.toBeInTheDocument();
  });

  // Before the backend answers, the status is the initial Idle even when a wallet exists, and the
  // screen would open its no-wallet edit mode for that wallet.
  it('/developer-settings waits on the loading spinner until the backend state has arrived', () => {
    renderAt('/developer-settings', { locked: false, ready: false, hydrated: false });
    expect(screen.getByTestId('root-suspense-fallback')).toBeInTheDocument();
    expect(screen.queryByTestId('developer-settings')).not.toBeInTheDocument();
  });
});

describe('app/PageRouter — the `*` catch-all (resolveRootView)', () => {
  it('renders Unlock when locked (resolveRootView → unlock)', () => {
    renderAt('/some/locked/path', { locked: true, ready: true, hydrated: true });
    expect(screen.getByTestId('unlock')).toBeInTheDocument();
  });

  it('renders the loading spinner before hydration, even while status is Idle (resolveRootView → loading)', () => {
    // MV3 service-worker cold-start: unlocked, not yet hydrated. Must show the
    // spinner, NEVER onboarding.
    renderAt('/some/cold-start/path', { locked: false, ready: false, hydrated: false });
    expect(screen.getByTestId('root-suspense-fallback')).toBeInTheDocument();
    expect(screen.queryByTestId('welcome')).not.toBeInTheDocument();
  });

  it('still shows the loading spinner for a returning (ready) user before hydration', () => {
    renderAt('/some/cold-start/path', { locked: false, ready: true, hydrated: false });
    expect(screen.getByTestId('root-suspense-fallback')).toBeInTheDocument();
  });

  it('renders Welcome once hydrated but not ready (resolveRootView → welcome)', () => {
    renderAt('/some/not-ready/path', { locked: false, ready: false, hydrated: true });
    expect(screen.getByTestId('welcome')).toBeInTheDocument();
  });

  it('SKIPs (resolveRootView → app) so an unknown path reaches the final Redirect', () => {
    renderAt('/totally-unknown-path', ready);
    const redirect = screen.getByTestId('redirect');
    expect(redirect).toBeInTheDocument();
    expect(redirect).toHaveAttribute('data-to', '/');
  });
});

describe('app/PageRouter — the `/` root route', () => {
  it('renders Explore inside TabLayout and resets history position (resolveRootView → app)', () => {
    renderAt('/', ready);
    expect(screen.getByTestId('tab-layout')).toContainElement(screen.getByTestId('explore'));
    expect(resetHistoryPositionMock).toHaveBeenCalledTimes(1);
  });

  // The remaining `/` arms are defense-in-depth: the earlier `*` catch-all
  // already handles every non-`app` ctx, so the `/` factory only ever runs with
  // `app` in production. We force the fallback by making `resolveRootView` return
  // `app` for the `*` call (so it SKIPs) and a different value for the `/` call.
  it('falls back to Unlock if resolveRootView unexpectedly reports unlock at the `/` factory', () => {
    resolveRootViewMock.mockReturnValueOnce('app').mockReturnValueOnce('unlock');
    renderAt('/', ready);
    expect(screen.getByTestId('unlock')).toBeInTheDocument();
  });

  it('falls back to the loading spinner if resolveRootView reports loading at the `/` factory', () => {
    resolveRootViewMock.mockReturnValueOnce('app').mockReturnValueOnce('loading');
    renderAt('/', ready);
    expect(screen.getByTestId('root-suspense-fallback')).toBeInTheDocument();
  });

  it('falls back to Welcome (default arm) for any other resolveRootView value at the `/` factory', () => {
    resolveRootViewMock.mockReturnValueOnce('app').mockReturnValueOnce('welcome');
    renderAt('/', ready);
    expect(screen.getByTestId('welcome')).toBeInTheDocument();
  });
});

describe('app/PageRouter — ready tab & full-screen routes', () => {
  it('does not expose the removed global ranking route', () => {
    renderAt('/arcade/rankings', ready);
    expect(screen.queryByTestId('arcade-rankings')).toBeNull();
    expect(screen.queryByTestId('arcade-coins')).toBeNull();
  });
  it.each(['coins'])('/arcade/%s is a wallet-ready full-screen subpage', page => {
    renderAt(`/arcade/${page}`, ready);
    expect(screen.getByTestId('full-screen-page')).toContainElement(screen.getByTestId(`arcade-${page}`));
  });

  it.each(['coins'])('/arcade/%s stays behind the wallet lock', page => {
    renderAt(`/arcade/${page}`, { ...ready, locked: true });
    expect(screen.queryByTestId(`arcade-${page}`)).toBeNull();
  });
  it('/history/:programId passes the program id into AllHistory inside TabLayout', () => {
    renderAt('/history/prog-1', ready);
    const el = screen.getByTestId('all-history');
    expect(screen.getByTestId('tab-layout')).toContainElement(el);
    expect(screen.queryByTestId('full-screen-page')).not.toBeInTheDocument();
    expect(el).toHaveAttribute('data-program-id', 'prog-1');
  });

  it('keeps every tab route in one page layer, and keeps that layer mounted under a slide page', () => {
    const { container, rerender } = renderAt('/browser', ready);
    const tabs = container.querySelector('[data-page-layer]');
    expect(tabs).not.toBeNull();

    // A tab change swaps panes inside the one tabs layer, never the layer itself.
    mockLocation.pathname = '/me';
    rerender(<PageRouter />);
    expect(container.querySelectorAll('[data-page-layer]')).toHaveLength(1);
    expect(container.querySelector('[data-page-layer]')).toBe(tabs);

    // Activity is a tab now, so it swaps into the same layer too.
    mockLocation.pathname = '/history';
    rerender(<PageRouter />);
    expect(container.querySelectorAll('[data-page-layer]')).toHaveLength(1);
    expect(container.querySelector('[data-page-layer]')).toBe(tabs);

    // A slide page (Markets, pushed from the topbar) stacks over the tabs layer, which stays mounted beneath it.
    mockLocation.pathname = '/markets';
    rerender(<PageRouter />);
    expect(container.querySelectorAll('[data-page-layer]')).toHaveLength(2);
    expect(tabs?.isConnected).toBe(true);
  });

  it('/history renders AllHistory with an empty (optional) program id', () => {
    renderAt('/history', ready);
    expect(screen.getByTestId('all-history')).toHaveAttribute('data-program-id', '');
  });

  it('/settings/:tabSlug passes the tab slug into Settings inside FullScreenPage', () => {
    renderAt('/settings/general', ready);
    const el = screen.getByTestId('settings');
    expect(screen.getByTestId('full-screen-page')).toContainElement(el);
    expect(el).toHaveAttribute('data-tab-slug', 'general');
  });

  it('/me renders the profile inside TabLayout', () => {
    renderAt('/me', ready);
    expect(screen.getByTestId('tab-layout')).toContainElement(screen.getByTestId('me'));
    expect(screen.queryByTestId('full-screen-page')).not.toBeInTheDocument();
  });

  it('/me/badges pushes the badge collection over the profile', () => {
    renderAt('/me/badges', ready);
    expect(screen.getByTestId('full-screen-page')).toContainElement(screen.getByTestId('my-badges'));
    expect(screen.getByTestId('full-screen-page')).toHaveAttribute('data-entrance', 'slide');
  });

  it.each([
    ['/rewards', '/me'],
    ['/rewards/quests', '/me'],
    ['/rewards/badges', '/me/badges']
  ])('%s redirects to %s while Rewards UI is disabled', (path, target) => {
    renderAt(path, ready);
    expect(screen.getByTestId('redirect')).toHaveAttribute('data-to', target);
    expect(screen.queryByTestId('rewards-page')).not.toBeInTheDocument();
  });

  it('/rewards pushes Seasonal Rewards overview in a slide FullScreenPage when Rewards UI is enabled', () => {
    mockRewardsUiEnabled.value = true;
    renderAt('/rewards', ready);
    expect(screen.getByTestId('full-screen-page')).toContainElement(screen.getByTestId('rewards-page'));
    expect(screen.getByTestId('rewards-page')).toHaveAttribute('data-tab', 'overview');
  });

  it('/rewards/:tab forwards the active tab to Seasonal Rewards when Rewards UI is enabled', () => {
    mockRewardsUiEnabled.value = true;
    renderAt('/rewards/quests', ready);
    expect(screen.getByTestId('rewards-page')).toHaveAttribute('data-tab', 'quests');
  });

  it('/settings redirects to Profile without a standalone Settings page', () => {
    renderAt('/settings', ready);
    expect(screen.getByTestId('redirect')).toHaveAttribute('data-to', '/me');
    expect(screen.queryByTestId('settings')).not.toBeInTheDocument();
    expect(screen.queryByTestId('full-screen-page')).not.toBeInTheDocument();
  });

  it('/settings/:tabSlug stays outside TabLayout so sub-pages keep their own layout', () => {
    renderAt('/settings/general', ready);
    expect(screen.queryByTestId('tab-layout')).not.toBeInTheDocument();
  });

  // Recovery phrase used to open a warning overlay on the Settings root, where the
  // tab bar covered its buttons. It is a routed sub-page now, so it gets the
  // full-screen layout, which hides the tab bar (FullScreenPage.test.tsx asserts
  // the `data-hide-navbar` flag it sets).
  it('/settings/reveal-seed-phrase renders full screen, outside TabLayout', () => {
    renderAt('/settings/reveal-seed-phrase', ready);
    const el = screen.getByTestId('settings');
    expect(screen.getByTestId('full-screen-page')).toContainElement(el);
    expect(screen.getByTestId('full-screen-page')).toHaveAttribute('data-entrance', 'slide');
    expect(screen.queryByTestId('tab-layout')).not.toBeInTheDocument();
    expect(el).toHaveAttribute('data-tab-slug', 'reveal-seed-phrase');
  });

  // Registered ahead of the generic `/settings/:tabSlug?` route above so it
  // matches first — otherwise that route's pattern would swallow this path
  // with tabSlug='network-endpoints' and render the wrong screen.
  it('/settings/network-endpoints renders DeveloperSettings in readOnly mode inside a sliding FullScreenPage', () => {
    renderAt('/settings/network-endpoints', ready);
    const el = screen.getByTestId('developer-settings');
    expect(screen.getByTestId('full-screen-page')).toContainElement(el);
    // Like every Settings sub-page it slides, so the tabs stay retained beneath it.
    expect(screen.getByTestId('full-screen-page')).toHaveAttribute('data-entrance', 'slide');
    expect(el).toHaveAttribute('data-read-only', 'true');
    expect(screen.queryByTestId('settings')).not.toBeInTheDocument();
  });

  // Three segments: the generic `/settings/:tabSlug?` route cannot match it, so it has its own route.
  it('/settings/recover-funds/:chainId/:lockId renders one lock inside a sliding FullScreenPage', () => {
    renderAt('/settings/recover-funds/11155111/42', ready);
    const el = screen.getByTestId('recover-funds-lock');
    expect(screen.getByTestId('full-screen-page')).toContainElement(el);
    expect(screen.getByTestId('full-screen-page')).toHaveAttribute('data-entrance', 'slide');
    expect(el).toHaveAttribute('data-chain-id', '11155111');
    expect(el).toHaveAttribute('data-lock-id', '42');
    expect(screen.queryByTestId('settings')).not.toBeInTheDocument();
    cleanup();

    // The list itself is the `recover-funds` settings tab.
    renderAt('/settings/recover-funds', ready);
    expect(screen.getByTestId('settings')).toHaveAttribute('data-tab-slug', 'recover-funds');
  });

  it('/browser renders Browser inside TabLayout', () => {
    renderAt('/browser', ready);
    expect(screen.getByTestId('tab-layout')).toContainElement(screen.getByTestId('browser'));
  });

  it('/receive renders Receive inside TabLayout', () => {
    renderAt('/receive', ready);
    expect(screen.getByTestId('tab-layout')).toContainElement(screen.getByTestId('receive'));
  });

  it('sends the retired /pending-notes to the Activity tab with its Pending filter chosen', () => {
    renderAt('/pending-notes', ready);
    expect(screen.getByTestId('redirect')).toHaveAttribute('data-to', '/history?filter=pending&view=list');
    cleanup();

    // Where that redirect lands: the Activity tab inside TabLayout.
    renderAt('/history', ready);
    expect(screen.getByTestId('tab-layout')).toContainElement(screen.getByTestId('all-history'));
    expect(screen.queryByTestId('full-screen-page')).not.toBeInTheDocument();
  });

  it('/history-details/:transactionId passes the id into HistoryDetails', () => {
    renderAt('/history-details/tx-42', ready);
    const el = screen.getByTestId('history-details');
    expect(screen.getByTestId('full-screen-page')).toContainElement(el);
    expect(el).toHaveAttribute('data-transaction-id', 'tx-42');
  });

  it('/token-detail/:tokenId passes the id into TokenDetail and remounts on token change', () => {
    const { rerender } = renderAt('/token-detail/tok-9', ready);
    let el = screen.getByTestId('token-detail');
    expect(screen.getByTestId('full-screen-page')).toContainElement(el);
    expect(el).toHaveAttribute('data-token-id', 'tok-9');
    expect(el).toHaveAttribute('data-initial-token-id', 'tok-9');

    mockLocation.pathname = '/token-detail/tok-10';
    rerender(<PageRouter />);
    el = screen.getByTestId('token-detail');
    expect(el).toHaveAttribute('data-token-id', 'tok-10');
    expect(el).toHaveAttribute('data-initial-token-id', 'tok-10');
  });

  it('/send/review renders ReviewTransaction inside FullScreenPage', () => {
    renderAt('/send/review', ready);
    expect(screen.getByTestId('full-screen-page')).toContainElement(screen.getByTestId('review-transaction'));
  });

  it('/send renders SendFlow (isLoading=false) inside TabLayout', () => {
    renderAt('/send', ready);
    const el = screen.getByTestId('send-flow');
    expect(screen.getByTestId('tab-layout')).toContainElement(el);
    expect(el).toHaveAttribute('data-is-loading', 'false');
  });

  it('/swap renders SwapFlow inside TabLayout when swap is enabled', () => {
    renderAt('/swap', ready);
    expect(screen.getByTestId('tab-layout')).toContainElement(screen.getByTestId('swap-flow'));
  });

  it('/swap redirects home when swap is disabled', () => {
    mockSwapEnabled.value = false;
    renderAt('/swap', ready);
    expect(screen.queryByTestId('swap-flow')).toBeNull();
    const redirect = screen.getByTestId('redirect');
    expect(redirect).toHaveAttribute('data-to', '/');
  });

  it('/earn/vaults/:vaultId/deposit/review passes the vault id into EarnDepositReview', () => {
    renderAt('/earn/vaults/v-1/deposit/review', ready);
    const el = screen.getByTestId('earn-deposit-review');
    expect(screen.getByTestId('full-screen-page')).toContainElement(el);
    expect(el).toHaveAttribute('data-vault-id', 'v-1');
  });

  it('/earn/vaults/:vaultId/deposit passes the vault id into EarnDepositAmount', () => {
    renderAt('/earn/vaults/v-2/deposit', ready);
    expect(screen.getByTestId('earn-deposit-amount')).toHaveAttribute('data-vault-id', 'v-2');
  });

  it('/earn/vaults/:vaultId passes the vault id into EarnVaultDetail', () => {
    renderAt('/earn/vaults/v-3', ready);
    expect(screen.getByTestId('earn-vault-detail')).toHaveAttribute('data-vault-id', 'v-3');
  });

  it('/earn/positions/:positionId passes the position id into EarnPositionDetail', () => {
    renderAt('/earn/positions/p-1', ready);
    expect(screen.getByTestId('earn-position-detail')).toHaveAttribute('data-position-id', 'p-1');
  });

  it('/earn/positions renders EarnPositions inside FullScreenPage', () => {
    renderAt('/earn/positions', ready);
    expect(screen.getByTestId('full-screen-page')).toContainElement(screen.getByTestId('earn-positions'));
  });

  it.each([
    ['/earn/borrow/new', 'borrow-new'],
    ['/earn/borrow/review', 'borrow-review']
  ])('%s is a page of its own, not a loan id', (path, testId) => {
    renderAt(path, ready);
    expect(screen.getByTestId('full-screen-page')).toContainElement(screen.getByTestId(testId));
    expect(screen.queryByTestId('borrow-loan')).not.toBeInTheDocument();
  });

  it('/earn/borrow/:loanId decodes the loan id', () => {
    renderAt('/earn/borrow/mtst1abc%3A0', ready);
    expect(screen.getByTestId('full-screen-page')).toContainElement(screen.getByTestId('borrow-loan'));
    expect(screen.getByTestId('borrow-loan')).toHaveAttribute('data-loan-id', 'mtst1abc:0');
  });

  it.each(['more', 'take', 'sell', 'repay', 'add'])('/earn/borrow/:loanId/%s opens that action', kind => {
    renderAt(`/earn/borrow/mtst1abc%3A0/${kind}`, ready);
    expect(screen.getByTestId('borrow-action')).toHaveAttribute('data-loan-id', 'mtst1abc:0');
    expect(screen.getByTestId('borrow-action')).toHaveAttribute('data-kind', kind);
  });

  it.each([
    ['an action that does not exist', '/earn/borrow/mtst1abc%3A0/other', '/earn/borrow/mtst1abc%3A0'],
    ['a loan id that will not decode', '/earn/borrow/%', '/earn']
  ])('redirects %s', (_, path, to) => {
    renderAt(path, ready);
    expect(screen.getByTestId('redirect')).toHaveAttribute('data-to', to);
  });

  it('/earn renders an (empty) TabLayout', () => {
    renderAt('/earn', ready);
    expect(screen.getByTestId('tab-layout')).toBeInTheDocument();
  });

  it('/generating-transaction/:txId renders the page without keepOpen', () => {
    renderAt('/generating-transaction/tx-a', ready);
    const el = screen.getByTestId('generating-transaction');
    expect(screen.getByTestId('full-screen-page')).toContainElement(el);
    expect(el).toHaveAttribute('data-tx-id', 'tx-a');
    expect(el).toHaveAttribute('data-keep-open', 'false');
  });

  it('/generating-transaction-full/:txId renders the page with keepOpen=true', () => {
    renderAt('/generating-transaction-full/tx-b', ready);
    const el = screen.getByTestId('generating-transaction');
    expect(el).toHaveAttribute('data-tx-id', 'tx-b');
    expect(el).toHaveAttribute('data-keep-open', 'true');
  });

  // Defense-in-depth: `onlyReady` guards every route above with `ctx.ready`, but
  // a ready-only factory can only be reached once `resolveRootView` is `app`,
  // which itself implies ready. Force `app` while ctx is NOT ready to exercise
  // `onlyReady`'s SKIP arm — the route drops through to the final Redirect.
  it('onlyReady SKIPs to the final Redirect when a route is reached without ctx.ready', () => {
    resolveRootViewMock.mockReturnValueOnce('app');
    renderAt('/send', { ready: false, locked: false, hydrated: true });
    const redirect = screen.getByTestId('redirect');
    expect(redirect).toBeInTheDocument();
    expect(redirect).toHaveAttribute('data-to', '/');
  });
});

describe('Miden Name routing', () => {
  afterEach(() => act(() => setMidenNameDeployment('testnet', undefined)));

  it('remounts the claim on deployment rotation and keeps the transaction status mounted', () => {
    const claim = renderAt('/miden-name', ready);
    expect(screen.getByTestId('root-suspense-fallback')).toBeInTheDocument();
    expect(screen.queryByTestId('miden-name-claim')).not.toBeInTheDocument();
    const snapshot = getBridgeConfigSnapshot();

    act(() => setMidenNameDeployment('testnet', TESTNET_MIDEN_NAME_DEPLOYMENT));
    const claimMount = screen.getByTestId('miden-name-claim').getAttribute('data-mount');
    expect(getBridgeConfigSnapshot()).toBe(snapshot);

    const rotation = {
      enabled: true,
      registryAccountIdHex: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      paymentFaucetIdHex: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      registryCreationBlock: 1
    };
    act(() => setMidenNameDeployment('testnet', rotation));
    expect(screen.getByTestId('miden-name-claim').getAttribute('data-mount')).not.toBe(claimMount);
    expect(getBridgeConfigSnapshot()).toBe(snapshot);

    claim.unmount();
    renderAt('/miden-name/status/tx-9', ready);
    const status = screen.getByTestId('miden-name-status');
    expect(status).toHaveAttribute('data-tx-id', 'tx-9');
    const statusMount = status.getAttribute('data-mount');
    const next = { ...rotation, registryAccountIdHex: '0xcccccccccccccccccccccccccccccc' };
    act(() => setMidenNameDeployment('testnet', next));
    expect(screen.getByTestId('miden-name-status').getAttribute('data-mount')).toBe(statusMount);
    expect(screen.getByTestId('miden-name-status')).toHaveAttribute('data-tx-id', 'tx-9');
    expect(getBridgeConfigSnapshot()).toBe(snapshot);

    act(() => setMidenNameDeployment('testnet', { ...next, enabled: false }));
    expect(screen.queryByTestId('miden-name-status')).not.toBeInTheDocument();
    expect(screen.getByTestId('root-suspense-fallback')).toBeInTheDocument();
    expect(getBridgeConfigSnapshot()).toBe(snapshot);
  });
});

describe('app/PageRouter — scroll & history side effects', () => {
  it('scrolls to top when the location trigger is a Push', () => {
    renderAt('/send', ready, Woozie.HistoryAction.Push);
    expect(scrollToMock).toHaveBeenCalledWith(0, 0);
  });

  it('does not scroll when the trigger is not a Push', () => {
    renderAt('/send', ready, Woozie.HistoryAction.Pop);
    expect(scrollToMock).not.toHaveBeenCalled();
  });

  it('does not reset history position for a non-root pathname', () => {
    renderAt('/send', ready);
    expect(resetHistoryPositionMock).not.toHaveBeenCalled();
  });

  it('both scrolls and resets history position on a Push to the root pathname', () => {
    renderAt('/', ready, Woozie.HistoryAction.Push);
    expect(scrollToMock).toHaveBeenCalledWith(0, 0);
    expect(resetHistoryPositionMock).toHaveBeenCalledTimes(1);
  });
});

describe('app/PageRouter - a just-created wallet finishing onboarding', () => {
  it('shows the loading view at the root and on unknown paths while the mark is held, then Home once released', () => {
    const mark = markOnboardingFinishing();
    try {
      renderAt('/', ready);
      expect(screen.getByTestId('root-suspense-fallback')).toBeInTheDocument();
      expect(screen.queryByTestId('explore')).not.toBeInTheDocument();
    } finally {
      act(() => mark.release());
    }
    expect(screen.getByTestId('explore')).toBeInTheDocument();
  });

  it('arms a held mark once the wallet is Ready on screen, so a stalled holder cannot hold the loading view forever', () => {
    jest.useFakeTimers();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const mark = markOnboardingFinishing();
    try {
      renderAt('/', ready);
      expect(screen.getByTestId('root-suspense-fallback')).toBeInTheDocument();
      act(() => {
        jest.advanceTimersByTime(ONBOARDING_FINISH_BUDGET_MS);
      });
      expect(screen.getByTestId('explore')).toBeInTheDocument();
      // The only trace a stalled holder leaves: lifecycle telemetry leaves the hold out.
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![0]).toContain(`${ONBOARDING_FINISH_BUDGET_MS} ms safety budget`);
    } finally {
      act(() => mark.release());
      warn.mockRestore();
      jest.useRealTimers();
    }
  });

  it('keeps the finishing mark out of the lifecycle telemetry ctx', () => {
    const mark = markOnboardingFinishing();
    try {
      renderAt('/', ready);
      expect(mockUseAppLifecycleTelemetry).toHaveBeenLastCalledWith({ ready: true, locked: false, hydrated: true });
    } finally {
      act(() => mark.release());
    }
  });
});

describe('app/PageRouter — app-lifecycle telemetry', () => {
  it('feeds the wallet readiness ctx to the lifecycle telemetry hook', () => {
    renderAt('/', ready);

    expect(mockUseAppLifecycleTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({ ready: true, locked: false, hydrated: true })
    );
  });

  it('reports the un-hydrated cold-start ctx so the open flow stays pending', () => {
    renderAt('/some/cold-start/path', { locked: false, ready: false, hydrated: false });

    expect(mockUseAppLifecycleTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({ ready: false, locked: false, hydrated: false })
    );
  });
});

// A correct guess whose window went away mid-call leaves its record behind; the next window to turn
// ready retires it (#1192).
describe('app/PageRouter - the lockout record', () => {
  it('retires the guess record once the wallet is ready', () => {
    renderAt('/', ready);
    expect(mockRetireLockoutRecord).toHaveBeenCalledTimes(1);
  });

  it('leaves the guess record alone while the wallet is locked', () => {
    renderAt('/', { locked: true, ready: false, hydrated: true });
    expect(mockRetireLockoutRecord).not.toHaveBeenCalled();
  });
});

describe('app/PageRouter - encoded route parameters', () => {
  it('hands a malformed activity group id on as absent, which the group page redirects', () => {
    renderAt('/activity/group/address/%', ready);
    const page = screen.getByTestId('activity-group');
    expect(page).toHaveAttribute('data-kind', 'address');
    expect(page).not.toHaveAttribute('data-id');
  });

  it('decodes a dApp group origin without dropping its scheme or port', () => {
    renderAt('/activity/group/dapp/https%3A%2F%2Fexample.test%3A8443', ready);
    const page = screen.getByTestId('activity-group');
    expect(page).toHaveAttribute('data-kind', 'dapp');
    expect(page).toHaveAttribute('data-id', 'https://example.test:8443');
  });

  it('redirects a contact whose address will not decode to the address book', () => {
    renderAt('/contacts/%', ready);
    expect(screen.queryByTestId('contact-detail')).not.toBeInTheDocument();
    expect(screen.getByTestId('redirect')).toHaveAttribute('data-to', '/settings/address-book');
  });

  it('still decodes a well-formed address for both pages', () => {
    const { unmount } = renderAt('/activity/group/address/mtst1%3Aabc', ready);
    expect(screen.getByTestId('activity-group')).toHaveAttribute('data-id', 'mtst1:abc');
    unmount();
    renderAt('/contacts/mtst1%3Aabc', ready);
    expect(screen.getByTestId('contact-detail')).toHaveAttribute('data-address', 'mtst1:abc');
  });
});

it('unfinished onboarding from an action popup opens its full-page surface after hydration', () => {
  renderAt('/some/not-ready/path', { popup: true, fullPage: false, locked: false, ready: false, hydrated: true });
  expect(screen.getByTestId('open-in-full-page')).toBeInTheDocument();
  expect(screen.queryByTestId('welcome')).not.toBeInTheDocument();
});

it('unfinished sidebar onboarding also returns to the full-page surface', () => {
  renderAt('/', { sidePanel: true, fullPage: false, locked: false, ready: false, hydrated: true });
  expect(screen.getByTestId('open-in-full-page')).toBeInTheDocument();
  expect(screen.queryByTestId('welcome')).not.toBeInTheDocument();
});

describe('app/PageRouter — Red Packet routes', () => {
  it('renders /red-packets when ready', () => {
    renderAt('/red-packets', ready);
    expect(screen.getByTestId('full-screen-page')).toContainElement(screen.getByTestId('red-packets-screen'));
  });

  it('renders /red-packets/create when ready', () => {
    renderAt('/red-packets/create', ready);
    expect(screen.getByTestId('full-screen-page')).toContainElement(screen.getByTestId('create-red-packet-screen'));
  });

  it('renders /red-packets/claim when ready', () => {
    renderAt('/red-packets/claim', ready);
    expect(screen.getByTestId('full-screen-page')).toContainElement(screen.getByTestId('claim-red-packet-screen'));
  });

  it('redirects /red-packets routes to / when features.redPackets kill-switch is false', () => {
    const snapshotMock = jest.mocked(FeatureAvailability.useBridgeConfigSnapshot);
    snapshotMock.mockReturnValue({
      network: 'testnet',
      status: 'ready',
      config: { features: { redPackets: false } } as never,
      derived: null,
      lastFetch: null
    });
    try {
      for (const route of ['/red-packets', '/red-packets/create', '/red-packets/claim']) {
        const { unmount } = renderAt(route, ready);
        expect(screen.getByTestId('redirect')).toHaveAttribute('data-to', '/');
        expect(screen.queryByTestId('red-packets-screen')).not.toBeInTheDocument();
        expect(screen.queryByTestId('create-red-packet-screen')).not.toBeInTheDocument();
        expect(screen.queryByTestId('claim-red-packet-screen')).not.toBeInTheDocument();
        unmount();
      }
    } finally {
      snapshotMock.mockImplementation(
        jest.requireActual<typeof FeatureAvailability>('lib/remote-config/use-feature-availability')
          .useBridgeConfigSnapshot
      );
    }
  });
});

describe('app/PageRouter — Perps routes and compliance guards', () => {
  afterEach(() => {
    mockPerpsAvailability.canOpenPerps = false;
    mockPerpsAvailability.closeOnly = false;
    mockPerpsAvailability.tradeAvailable = false;
    mockPerpsAvailability.recoveryAvailable = false;
    mockPerpsAvailability.configResolved = true;
  });

  it('redirects /perps to / when geolocked or disabled with $0 exposure', () => {
    mockPerpsAvailability.canOpenPerps = false;
    mockPerpsAvailability.recoveryAvailable = true;
    mockPerpsAvailability.configResolved = true;

    renderAt('/perps', ready);
    expect(screen.getByTestId('redirect')).toHaveAttribute('data-to', '/');
    expect(screen.queryByTestId('perps-root')).not.toBeInTheDocument();
  });

  it('always allows /perps/recovery when perps endpoints exist even under geolock and $0 exposure', () => {
    mockPerpsAvailability.canOpenPerps = false;
    mockPerpsAvailability.recoveryAvailable = true;
    mockPerpsAvailability.configResolved = true;

    renderAt('/perps/recovery', ready);
    expect(screen.getByTestId('full-screen-page')).toContainElement(screen.getByTestId('perps-recovery'));
  });

  it('enforces Close-Only Safe Mode by redirecting deposit/trade opens to /perps while allowing withdraw and positions', () => {
    mockPerpsAvailability.canOpenPerps = true;
    mockPerpsAvailability.closeOnly = true;
    mockPerpsAvailability.tradeAvailable = false;
    mockPerpsAvailability.recoveryAvailable = true;

    const { unmount } = renderAt('/perps/deposit', ready);
    expect(screen.getByTestId('redirect')).toHaveAttribute('data-to', '/perps');
    unmount();

    const { unmount: unmountTrade } = renderAt('/perps/trade/BTC', ready);
    expect(screen.getByTestId('redirect')).toHaveAttribute('data-to', '/perps');
    unmountTrade();

    const { unmount: unmountWithdraw } = renderAt('/perps/withdraw', ready);
    expect(screen.getByTestId('full-screen-page')).toContainElement(screen.getByTestId('perps-withdraw'));
    unmountWithdraw();

    renderAt('/perps/position/BTC', ready);
    expect(screen.getByTestId('perps-position')).toHaveAttribute('data-coin', 'BTC');
  });

  it('renders /perps and its subroutes in sliding FullScreenPages when trade is enabled', () => {
    mockPerpsAvailability.canOpenPerps = true;
    mockPerpsAvailability.tradeAvailable = true;
    mockPerpsAvailability.recoveryAvailable = true;

    const { unmount } = renderAt('/perps', ready);
    expect(screen.getByTestId('full-screen-page')).toContainElement(screen.getByTestId('markets-root'));
    expect(screen.getByTestId('full-screen-page')).toHaveAttribute('data-entrance', 'slide');
    expect(screen.queryByTestId('tab-layout')).not.toBeInTheDocument();
    expect(screen.getByTestId('markets-root')).toHaveAttribute('data-initial-lens', 'perps');
    unmount();

    renderAt('/perps/market/ETH', ready);
    expect(screen.getByTestId('full-screen-page')).toContainElement(screen.getByTestId('perps-market'));
    expect(screen.getByTestId('perps-market')).toHaveAttribute('data-coin', 'ETH');
  });

  it('wires root transfer reconciler and keeps /perps* in suspense while configResolved is false', () => {
    mockPerpsAvailability.canOpenPerps = false;
    mockPerpsAvailability.closeOnly = false;
    mockPerpsAvailability.tradeAvailable = false;
    mockPerpsAvailability.configResolved = false;

    for (const path of ['/perps', '/perps/market/BTC', '/perps/trade/BTC', '/perps/position/BTC']) {
      const { unmount } = renderAt(path, ready);
      expect(screen.getByTestId('root-suspense-fallback')).toBeInTheDocument();
      expect(screen.queryByTestId('redirect')).not.toBeInTheDocument();
      unmount();
    }

    expect(mockUsePerpsTransferReconciler).toHaveBeenCalledWith(false, 'account-a', expect.anything(), true);

    mockUsePerpsTransferReconciler.mockClear();
    mockPerpsAvailability.configResolved = true;
    const { unmount: unmountResolved } = renderAt('/perps', ready);
    expect(mockUsePerpsTransferReconciler).toHaveBeenCalledWith(true, 'account-a', expect.anything(), true);
    unmountResolved();

    mockUsePerpsTransferReconciler.mockClear();
    mockPerpsAvailability.tradeAvailable = true;
    mockPerpsAvailability.canOpenPerps = true;
    const { unmount: unmountTrade } = renderAt('/perps', ready);
    expect(mockUsePerpsTransferReconciler).toHaveBeenCalledWith(true, 'account-a', expect.anything(), false);
    unmountTrade();

    mockUsePerpsTransferReconciler.mockClear();
    renderAt('/perps', { ready: true, locked: true, hydrated: true });
    expect(mockUsePerpsTransferReconciler).toHaveBeenCalledWith(false, 'account-a', expect.anything(), false);
  });

  it('activates shared PerpsRuntimeProvider with skipTransferReconcile across /perps* routes and deactivates off-perps or locked', () => {
    mockPerpsAvailability.configResolved = true;
    mockPerpsAvailability.canOpenPerps = true;
    mockPerpsAvailability.tradeAvailable = true;
    mockPerpsAvailability.recoveryAvailable = true;
    mockPerpsAvailability.closeOnly = false;

    for (const path of ['/perps', '/perps/market/ETH', '/perps/trade/ETH', '/perps/recovery']) {
      mockPerpsRuntimeProvider.mockClear();
      const { unmount } = renderAt(path, ready);
      expect(mockPerpsRuntimeProvider).toHaveBeenLastCalledWith({ active: true, skipTransferReconcile: true });
      unmount();
    }

    mockPerpsRuntimeProvider.mockClear();
    const { unmount: unmountHome } = renderAt('/', ready);
    expect(mockPerpsRuntimeProvider).toHaveBeenLastCalledWith({ active: false, skipTransferReconcile: true });
    unmountHome();

    mockPerpsRuntimeProvider.mockClear();
    const { unmount: unmountLocked } = renderAt('/perps', { ready: true, locked: true, hydrated: true });
    expect(mockPerpsRuntimeProvider).toHaveBeenLastCalledWith({ active: false, skipTransferReconcile: true });
    unmountLocked();

    mockPerpsRuntimeProvider.mockClear();
    act(() => backgroundLockPending.set(true));
    const { unmount: unmountParked } = renderAt('/perps', ready);
    expect(mockPerpsRuntimeProvider).toHaveBeenLastCalledWith({ active: false, skipTransferReconcile: true });
    unmountParked();
    act(() => backgroundLockPending.set(false));

    mockPerpsAvailability.canOpenPerps = false;
    mockPerpsAvailability.recoveryAvailable = true;
    mockPerpsRuntimeProvider.mockClear();
    const { unmount: unmountDisabledPerps } = renderAt('/perps', ready);
    expect(mockPerpsRuntimeProvider).toHaveBeenLastCalledWith({ active: false, skipTransferReconcile: true });
    unmountDisabledPerps();

    mockPerpsRuntimeProvider.mockClear();
    const { unmount: unmountRecoveryOnly } = renderAt('/perps/recovery', ready);
    expect(mockPerpsRuntimeProvider).toHaveBeenLastCalledWith({ active: true, skipTransferReconcile: true });
    unmountRecoveryOnly();

    mockPerpsAvailability.canOpenPerps = true;
    mockPerpsAvailability.configResolved = false;
    mockPerpsRuntimeProvider.mockClear();
    const { unmount: unmountUnresolved } = renderAt('/perps', ready);
    expect(mockPerpsRuntimeProvider).toHaveBeenLastCalledWith({ active: false, skipTransferReconcile: true });
    unmountUnresolved();

    mockPerpsAvailability.configResolved = true;
    mockPerpsRuntimeProvider.mockClear();
    try {
      mockAccount = null;
      const { unmount: unmountOnboarding } = renderAt('/', { ready: false, locked: false, hydrated: true });
      expect(mockPerpsRuntimeProvider).toHaveBeenLastCalledWith({ active: false, skipTransferReconcile: true });
      unmountOnboarding();

      mockPerpsRuntimeProvider.mockClear();
      renderAt('/perps', ready);
      expect(mockPerpsRuntimeProvider).toHaveBeenLastCalledWith({ active: false, skipTransferReconcile: true });
    } finally {
      mockAccount = { publicKey: 'account-a' };
    }
  });
});

describe('app/PageRouter — Predictions routes and compliance guards', () => {
  afterEach(() => {
    mockExtension.value = false;
    mockLocation.search = '';
    mockPredictionsAvailability.canOpenPredictions = false;
    mockPredictionsAvailability.closeOnly = false;
    mockPredictionsAvailability.tradeAvailable = false;
    mockPredictionsAvailability.recoveryAvailable = false;
    mockPredictionsAvailability.configResolved = true;
  });

  it('redirects /predictions to / when disabled with $0 exposure', () => {
    mockPredictionsAvailability.canOpenPredictions = false;
    mockPredictionsAvailability.recoveryAvailable = true;
    mockPredictionsAvailability.configResolved = true;

    renderAt('/predictions', ready);
    expect(screen.getByTestId('redirect')).toHaveAttribute('data-to', '/');
    expect(screen.queryByTestId('predictions-root')).not.toBeInTheDocument();
  });

  it('renders /predictions and its subroutes in sliding FullScreenPages when enabled', () => {
    mockPredictionsAvailability.canOpenPredictions = true;
    mockPredictionsAvailability.tradeAvailable = true;
    mockPredictionsAvailability.recoveryAvailable = true;

    const { unmount } = renderAt('/predictions', ready);
    expect(screen.getByTestId('full-screen-page')).toContainElement(screen.getByTestId('markets-root'));
    expect(screen.getByTestId('full-screen-page')).toHaveAttribute('data-entrance', 'slide');
    expect(screen.getByTestId('markets-root')).toHaveAttribute('data-initial-lens', 'predictions');
    expect(screen.queryByTestId('tab-layout')).not.toBeInTheDocument();
    unmount();

    renderAt('/predictions/event/101', ready);
    expect(screen.getByTestId('full-screen-page')).toContainElement(screen.getByTestId('predictions-event'));
    expect(screen.getByTestId('predictions-event')).toHaveAttribute('data-event-id', '101');
  });

  it('enforces Close-Only Safe Mode on Predictions by blocking deposit/trade and allowing withdraw/positions', () => {
    mockPredictionsAvailability.canOpenPredictions = true;
    mockPredictionsAvailability.closeOnly = true;
    mockPredictionsAvailability.tradeAvailable = false;
    mockPredictionsAvailability.recoveryAvailable = true;

    const { unmount: unmountDeposit } = renderAt('/predictions/deposit', ready);
    expect(screen.getByTestId('redirect')).toHaveAttribute('data-to', '/predictions');
    unmountDeposit();

    const { unmount: unmountTrade } = renderAt('/predictions/trade/101', ready);
    expect(screen.getByTestId('redirect')).toHaveAttribute('data-to', '/predictions');
    unmountTrade();

    const { unmount: unmountSell } = renderAt('/predictions/trade/101?side=0&action=sell', ready);
    expect(screen.getByTestId('full-screen-page')).toContainElement(screen.getByTestId('predictions-trade'));
    expect(screen.getByTestId('predictions-trade')).toHaveAttribute('data-outcome-id', '101');
    unmountSell();

    const { unmount: unmountWithdraw } = renderAt('/predictions/withdraw', ready);
    expect(screen.getByTestId('full-screen-page')).toContainElement(screen.getByTestId('predictions-withdraw'));
    unmountWithdraw();

    renderAt('/predictions/position/1010', ready);
    expect(screen.getByTestId('predictions-position')).toHaveAttribute('data-encoding', '1010');
  });

  it('wires Predictions transfer reconciler and guards /predictions/recovery on recoveryAvailable', () => {
    mockPredictionsAvailability.canOpenPredictions = false;
    mockPredictionsAvailability.recoveryAvailable = true;
    mockPredictionsAvailability.configResolved = true;

    const { unmount } = renderAt('/predictions/recovery', ready);
    expect(screen.getByTestId('full-screen-page')).toContainElement(screen.getByTestId('predictions-recovery'));
    unmount();

    mockUsePredictionsTransferReconciler.mockClear();
    mockPredictionsAvailability.tradeAvailable = true;
    mockPredictionsAvailability.canOpenPredictions = true;
    renderAt('/predictions', ready);
    expect(mockUsePredictionsTransferReconciler).toHaveBeenCalledWith(true, 'account-a', expect.anything(), false);
  });

  it('shows suspense fallback across /predictions routes while remote config is unresolved', () => {
    mockPredictionsAvailability.configResolved = false;
    mockPredictionsAvailability.canOpenPredictions = false;
    mockPredictionsAvailability.recoveryAvailable = false;

    for (const path of ['/predictions', '/predictions/recovery', '/predictions/history', '/predictions/trade/101']) {
      const { unmount } = renderAt(path, ready);
      expect(screen.getByTestId('root-suspense-fallback')).toBeInTheDocument();
      expect(screen.queryByTestId('redirect')).not.toBeInTheDocument();
      unmount();
    }
  });

  it('renders /predictions routes directly in Command without TabLayout or FullScreenPage', () => {
    mockExtension.value = true;
    mockPredictionsAvailability.configResolved = true;
    mockPredictionsAvailability.canOpenPredictions = true;
    mockPredictionsAvailability.recoveryAvailable = true;

    const commandReady = { ...ready, fullPage: true };
    const { unmount: unmountRoot } = renderAt('/predictions', commandReady);
    expect(screen.getByTestId('command-workbench')).toBeInTheDocument();
    expect(screen.getByTestId('markets-root')).toHaveAttribute('data-initial-lens', 'predictions');
    expect(screen.queryByTestId('tab-layout')).not.toBeInTheDocument();
    unmountRoot();

    for (const [path, testId] of [
      ['/predictions/history', 'predictions-history'],
      ['/predictions/recovery', 'predictions-recovery'],
      ['/predictions/event/101', 'predictions-event'],
      ['/predictions/trade/101', 'predictions-trade'],
      ['/predictions/position/1010', 'predictions-position']
    ] as const) {
      const { unmount } = renderAt(path, commandReady);
      expect(screen.getByTestId('command-workbench')).toBeInTheDocument();
      expect(screen.getByTestId(testId)).toBeInTheDocument();
      expect(screen.queryByTestId('full-screen-page')).not.toBeInTheDocument();
      unmount();
    }
  });

  it('renders /predictions/history in FullScreenPage when enabled and rejects invalid integer params', () => {
    mockPredictionsAvailability.configResolved = true;
    mockPredictionsAvailability.canOpenPredictions = true;

    const { unmount: unmountHistory } = renderAt('/predictions/history', ready);
    expect(screen.getByTestId('full-screen-page')).toContainElement(screen.getByTestId('predictions-history'));
    unmountHistory();

    for (const invalidPath of [
      '/predictions/event/not-a-number',
      '/predictions/trade/-1',
      '/predictions/position/1.5'
    ]) {
      const { unmount } = renderAt(invalidPath, ready);
      expect(screen.getByTestId('redirect')).toHaveAttribute('data-to', '/predictions');
      unmount();
    }
  });

  it('re-evaluates closeOnly trade action when query string changes in place on /predictions/trade/:outcomeId', () => {
    mockPredictionsAvailability.configResolved = true;
    mockPredictionsAvailability.canOpenPredictions = true;
    mockPredictionsAvailability.closeOnly = true;
    mockPredictionsAvailability.tradeAvailable = false;
    mockPredictionsAvailability.recoveryAvailable = true;

    const { rerender } = renderAt('/predictions/trade/101?action=buy', ready);
    expect(screen.getByTestId('redirect')).toHaveAttribute('data-to', '/predictions');
    expect(screen.queryByTestId('predictions-trade')).not.toBeInTheDocument();

    mockLocation.search = '?action=sell';
    rerender(<PageRouter />);
    expect(screen.getByTestId('full-screen-page')).toContainElement(screen.getByTestId('predictions-trade'));
    expect(screen.getByTestId('predictions-trade')).toHaveAttribute('data-outcome-id', '101');

    mockLocation.search = '?action=buy';
    rerender(<PageRouter />);
    expect(screen.getByTestId('redirect')).toHaveAttribute('data-to', '/predictions');
    expect(screen.queryByTestId('predictions-trade')).not.toBeInTheDocument();
  });

  it('does not re-resolve non-trade routes when only the query string changes', () => {
    const resolveSpy = jest.spyOn(Woozie.Router, 'resolve');
    try {
      const { rerender } = renderAt('/history?filter=all', ready);
      expect(screen.getByTestId('all-history')).toBeInTheDocument();
      expect(resolveSpy).toHaveBeenCalledTimes(1);

      mockLocation.search = '?filter=swap';
      rerender(<PageRouter />);
      expect(resolveSpy).toHaveBeenCalledTimes(1);
    } finally {
      resolveSpy.mockRestore();
    }
  });
});

describe('app/PageRouter - unified /markets routes', () => {
  beforeEach(() => {
    mockExtension.value = false;
    mockPerpsAvailability.canOpenPerps = true;
    mockPerpsAvailability.configResolved = true;
    mockPredictionsAvailability.canOpenPredictions = true;
    mockPredictionsAvailability.configResolved = true;
    useMarketsWatchlistStore.getState().setRouteLensOverride(null);
  });

  afterEach(() => {
    mockExtension.value = false;
    mockPerpsAvailability.canOpenPerps = false;
    mockPredictionsAvailability.canOpenPredictions = false;
    useMarketsWatchlistStore.getState().setRouteLensOverride(null);
  });

  it.each([
    ['/markets', 'omitted'],
    ['/markets/spot', 'spot'],
    ['/markets/perps', 'perps'],
    ['/markets/predictions', 'predictions'],
    ['/perps', 'perps'],
    ['/predictions', 'predictions']
  ] as const)('renders %s in a sliding FullScreenPage and Command mode with initialLens=%s', (path, lens) => {
    const { unmount } = renderAt(path, ready);
    expect(screen.getByTestId('full-screen-page')).toContainElement(screen.getByTestId('markets-root'));
    expect(screen.getByTestId('full-screen-page')).toHaveAttribute('data-entrance', 'slide');
    expect(screen.queryByTestId('tab-layout')).not.toBeInTheDocument();
    expect(screen.getByTestId('markets-root')).toHaveAttribute('data-initial-lens', lens);
    expect(screen.getByTestId('markets-root')).toHaveAttribute('data-route-path', path);
    unmount();

    mockExtension.value = true;
    renderAt(path, { ...ready, fullPage: true });
    expect(screen.getByTestId('command-workbench')).toContainElement(screen.getByTestId('markets-root'));
    expect(screen.getByTestId('markets-root')).toHaveAttribute('data-initial-lens', lens);
    expect(screen.getByTestId('markets-root')).toHaveAttribute('data-route-path', path);
  });

  it('redirects /markets/perps and /markets/predictions back to /markets when venue disabled', () => {
    mockPerpsAvailability.canOpenPerps = false;
    mockPredictionsAvailability.canOpenPredictions = false;

    const { unmount } = renderAt('/markets/perps', ready);
    expect(screen.getByTestId('redirect')).toHaveAttribute('data-to', '/markets');
    unmount();

    renderAt('/markets/predictions', ready);
    expect(screen.getByTestId('redirect')).toHaveAttribute('data-to', '/markets');
  });

  it('keeps PerpsRuntimeProvider public on /markets Pulse and activates full runtime on /markets/perps', () => {
    mockPerpsRuntimeProvider.mockClear();
    const { unmount } = renderAt('/markets', ready);
    expect(mockPerpsRuntimeProvider).toHaveBeenLastCalledWith({ active: false, skipTransferReconcile: true });
    unmount();

    mockPerpsRuntimeProvider.mockClear();
    renderAt('/markets/perps', ready);
    expect(mockPerpsRuntimeProvider).toHaveBeenLastCalledWith({ active: true, skipTransferReconcile: true });
  });

  it('updates PerpsRuntimeProvider when the active Markets route lens override changes', () => {
    mockPerpsRuntimeProvider.mockClear();
    const marketsView = renderAt('/markets', ready);
    expect(mockPerpsRuntimeProvider).toHaveBeenLastCalledWith({ active: false, skipTransferReconcile: true });

    act(() => {
      useMarketsWatchlistStore.getState().setRouteLensOverride({ pathname: '/markets', lens: 'perps' });
    });
    expect(mockPerpsRuntimeProvider).toHaveBeenLastCalledWith({ active: true, skipTransferReconcile: true });
    marketsView.unmount();

    mockPerpsRuntimeProvider.mockClear();
    const perpsMarketsView = renderAt('/markets/perps', ready);
    expect(mockPerpsRuntimeProvider).toHaveBeenLastCalledWith({ active: true, skipTransferReconcile: true });

    act(() => {
      useMarketsWatchlistStore.getState().setRouteLensOverride({ pathname: '/markets/perps', lens: 'spot' });
    });
    expect(mockPerpsRuntimeProvider).toHaveBeenLastCalledWith({ active: false, skipTransferReconcile: true });

    mockLocation.pathname = '/perps/market/BTC';
    perpsMarketsView.rerender(<PageRouter />);
    expect(mockPerpsRuntimeProvider).toHaveBeenLastCalledWith({ active: true, skipTransferReconcile: true });
    perpsMarketsView.unmount();

    mockPerpsRuntimeProvider.mockClear();
    const perpsAliasView = renderAt('/perps', ready);
    expect(mockPerpsRuntimeProvider).toHaveBeenLastCalledWith({ active: true, skipTransferReconcile: true });

    act(() => {
      useMarketsWatchlistStore.getState().setRouteLensOverride({ pathname: '/perps', lens: 'pulse' });
    });
    expect(mockPerpsRuntimeProvider).toHaveBeenLastCalledWith({ active: false, skipTransferReconcile: true });
    perpsAliasView.unmount();
  });
});
