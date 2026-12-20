/**
 * Telemetry domain types.
 *
 * Every field is a closed literal union or a number. There is deliberately no
 * free-form `string` field, no `object` field, and no index signature anywhere
 * in `TelemetryWirePayload`. That is the design's primary privacy guarantee: an
 * address, an amount, a note id, or an `error.message` has no field it could
 * occupy, so it fails `yarn ts` before any test runs.
 *
 * Do not add a `string` field to the wire payload. Add a literal union.
 */

export type TelemetryFlow =
  | 'open'
  | 'unlock'
  | 'create'
  | 'import'
  | 'recover'
  | 'return'
  | 'fund'
  | 'receive_share'
  | 'send'
  | 'swap'
  | 'earn'
  | 'perps'
  | 'predictions'
  | 'dapp_connect'
  | 'dapp_tx'
  | 'guardian_rotate'
  | 'note_handle'
  | 'activity_view';

/**
 * What a `settled` event is about: one operation the wallet carried out on the
 * user's behalf, after the screen that asked for it was done.
 *
 * A separate union from `TelemetryFlow` because these are not things a person
 * did — they are things the wallet did, and they succeed or fail long after the
 * flow that started them reported `completed`. Every send, swap, claim, earn
 * movement, bridge, and guardian operation becomes one of these, which is what
 * makes "did it actually land" answerable at all.
 *
 * Coarser than the transaction types in `ITransactionType` on purpose. These
 * names are a reporting vocabulary, and a new row type appearing in the database
 * should not silently mint a new event name in the dashboard — it maps onto
 * `other` until somebody decides it deserves its own.
 */
export type TelemetryOperation =
  | 'tx_send'
  | 'tx_receive'
  | 'tx_swap'
  | 'tx_earn'
  | 'tx_bridge'
  | 'tx_guardian'
  | 'tx_dapp'
  | 'tx_other'
  // Hyperliquid Perpetuals order submission (resting, market/trigger fill, or errored).
  | 'perps_order'
  // Prediction Markets order submission (resting, filled, or errored).
  | 'predictions_order'
  // Not a transaction: one prove attempt, whose outcome says whether the
  // delegated prover is healthy and whether the user paid for a fallback.
  | 'prove'
  // Not transactions: an outage of something the wallet depends on. The category
  // is in the name rather than in a field so a dashboard can chart one service
  // without unpacking props. Reported twice — `errored` when the outage begins
  // and `completed` with a duration when it lifts — so an outage the user never
  // saw the end of still reports that it started.
  | 'service_prover'
  | 'service_node'
  | 'service_network'
  // Not transactions: the move of a device-wrapped key to the current wrap
  // format, which the wallet does by itself at unlock. `completed` is one key
  // kind that moved; `errored` is one attempt that failed and left the old wrap
  // in use. The key kind is in the name, as for the services above.
  | 'rewrap_vault_key'
  | 'rewrap_hot_key';

export type TelemetryResult = 'completed' | 'cancelled' | 'errored';

/**
 * The furthest screen a flow reached, reported on `ended`.
 *
 * Without this, a multi-step flow is unanalysable: an abandoned send and an
 * abandoned swap both arrive as one `flow_started` with no indication of where
 * the user stopped, so "where do people get stuck" — the question this telemetry
 * exists to answer — cannot be asked of the data at all. With it, the
 * distribution of `step` across cancelled flows IS the drop-off funnel.
 *
 * One union shared by every flow rather than one per flow, because the receiving
 * side groups by `flow` anyway and a discriminated pair would make the wire
 * payload's type depend on the flow — which is exactly the kind of open shape
 * this module refuses. Names are screen identities, never user data.
 */
export type TelemetryStep =
  // send
  | 'select_recipient'
  | 'select_amount'
  | 'select_route'
  // send / swap / earn / bridge shared terminal step
  | 'review'
  | 'status'
  | 'submitting'
  // swap
  | 'swap_amounts'
  // onboarding — named exhaustively, because first-run drop-off is the single
  // most actionable funnel the wallet has and a partial map would leave the
  // gaps invisible rather than merely unnamed
  | 'choose_protection'
  | 'setup_passcode'
  | 'setup_biometric'
  | 'set_password'
  | 'recovery_method'
  | 'choose_guardian'
  | 'enter_phrase'
  // dApp approval
  | 'awaiting_approval'
  // Pipeline stages, for a `settled` operation rather than a screen. Where a
  // transaction died is the difference between "the prover is down" and "the
  // node rejected it", and it is the single most diagnostic fact a failure
  // carries. Mapped from the row's own `stage`, which the pipeline already
  // records for the progress screen — `submitting` above is deliberately the
  // same name, being the same moment seen from the two sides.
  | 'syncing'
  | 'executing'
  | 'proving'
  | 'confirming'
  | 'signing'
  // The opaque middle, and the reason it needs a name of its own. A non-guardian
  // transaction is stamped `sending` once at pickup and runs execute, prove and
  // submit under it, as does a guardian transaction whose leaf ran in the
  // offscreen document — so a prover failure and a node rejection are genuinely
  // indistinguishable from the stage there. Folding it into `submitting` was the
  // tempting reading and the wrong one: it would file every prover outage on the
  // wallet's commonest transaction as a node problem, which is the single fact
  // this reporting exists to establish. Cross it with `errorKind` to narrow it.
  | 'sending'
  // Which prover produced the proof, for a `prove` operation. `prove_fallback`
  // is the case worth watching: the delegated prover failed, the local one
  // picked it up, the transaction succeeded, and the user waited twice.
  | 'prove_delegate'
  | 'prove_local'
  | 'prove_fallback';

/** Broad categories only. Never a message, code, or detail string. The privacy policy lists each one. */
export const TELEMETRY_ERROR_KINDS = [
  'network',
  'rpc',
  'proving',
  'validation',
  'storage',
  'auth',
  'timeout',
  'unknown'
] as const;

export type TelemetryErrorKind = (typeof TELEMETRY_ERROR_KINDS)[number];

export type TelemetryPlatform = 'extension' | 'ios' | 'android';

/**
 * The network the wallet was on. One build reaches every network, so without it a mainnet failure reads the same as
 * a testnet one.
 */
export type TelemetryNetwork = 'mainnet' | 'testnet' | 'devnet' | 'localnet';

/**
 * The identifier shared by every flow in one run of the app.
 *
 * Minted in memory when the app starts and thrown away when it stops. It is
 * what makes a sequence of events readable as something a person did — "opened
 * the wallet, went to swap, gave up at review, sent instead" — which the
 * per-flow id alone can never express, since it is by construction unrelated to
 * every other id.
 *
 * The trade is deliberate and bounded. Within one run, the flows a person
 * performed are linkable to each other; across runs, and across devices,
 * nothing is. It touches no storage, so an app restart mints a fresh one, and
 * it rotates on its own after `RUN_IDLE_ROTATE_MS` so a window left open for a
 * week is not one week-long trail.
 */
export type TelemetryRunId = string;

export interface FlowStartedEvent {
  phase: 'started';
  flow: TelemetryFlow;
  /**
   * Ephemeral, in-memory, never persisted. Exists only to join this event to
   * its `ended` counterpart so an unmatched `started` can be read as an
   * abandoned flow. Never reused.
   */
  flowId: string;
  runId: TelemetryRunId;
}

export interface FlowEndedEvent {
  phase: 'ended';
  flow: TelemetryFlow;
  flowId: string;
  runId: TelemetryRunId;
  result: TelemetryResult;
  errorKind?: TelemetryErrorKind;
  durationMs: number;
  /**
   * Furthest step reached. Absent for single-screen flows, which have no step
   * worth naming, and for a flow abandoned before it recorded one.
   */
  step?: TelemetryStep;
}

/**
 * One operation the wallet finished, reported after the fact.
 *
 * A single event rather than a pair, unlike a flow. A flow is reported twice
 * because the user can walk away from it, and an unmatched `started` is what
 * makes abandonment visible. An operation cannot be abandoned — the wallet
 * either finished it or failed it — so there is nothing for a second event to
 * disambiguate, and minting a `started` for one would add unmatched events to
 * the very population the abandonment signal is computed from.
 *
 * It carries no `flowId` for the same reason: there is no sibling to pair with.
 * Linking a settlement back to the flow that started it would mean writing a
 * telemetry identifier onto the transaction row, and that row is durable storage
 * — which would turn an in-memory id into a persisted one and break the
 * guarantee outright. So the two are joined by time and run, or not at all.
 */
export interface OperationSettledEvent {
  phase: 'settled';
  operation: TelemetryOperation;
  runId: TelemetryRunId;
  /** `completed` or `errored`. An operation is never `cancelled` by the user. */
  result: Exclude<TelemetryResult, 'cancelled'>;
  errorKind?: TelemetryErrorKind;
  /**
   * How long the wallet spent on it, end to end.
   *
   * Optional, because for some outcomes there is no such interval and a made-up
   * one is worse than none. A row reconciled when the user finally taps Retry
   * has been sitting there for however long the user was away, and reporting
   * that as the operation's duration would put "time until someone came back" in
   * the same distribution as "time the send took" — where a handful of them
   * would own the tail. Absent is readable; zero is not, since zero averages.
   */
  durationMs?: number;
  /** Where it got to: the pipeline stage, or which prover ran. */
  step?: TelemetryStep;
}

/**
 * Screens a session visit can name. Closed, and by route rather than by mount, so a tab the app keeps mounted under
 * the visible one never counts. `tx_status` is the generating-transaction page; `other` is every route outside the
 * list (settings, contacts, a token's detail), so no path or id has a place to land.
 */
export const TELEMETRY_SCREENS = [
  'overview',
  'send',
  'receive',
  'funding',
  'swap',
  'earn',
  'markets',
  'perps',
  'predictions',
  'explore',
  'activity',
  'me',
  'tx_status',
  'other'
] as const;

export type TelemetryScreen = (typeof TELEMETRY_SCREENS)[number];

/** How the visit was reached. Explicit labels describe a known route change. */
export const TELEMETRY_NAV_SOURCES = [
  'initial',
  'push',
  'back',
  'replace',
  'resume',
  'bottom_nav',
  'home_actions',
  'edge_swipe'
] as const;

export type TelemetryNavSource = (typeof TELEMETRY_NAV_SOURCES)[number];

/** Where the wallet UI runs. The browser extension's approval window has its own flows and is not a surface here. */
export const TELEMETRY_SURFACES = ['popup', 'side_panel', 'full_page', 'app'] as const;

export type TelemetrySurface = (typeof TELEMETRY_SURFACES)[number];

/**
 * One qualified, visible stretch on one screen, reported when it ends.
 *
 * Unlike a flow there is no `started` half: a visit the popup closed on is lost and reads as missing data, which is
 * honest, where a pair would let the receiver invent an abandonment. `visibleMs` counts only time the document was
 * visible. `order` is a per-run counter that orders one window's visits and claims nothing across windows.
 */
export interface ScreenVisitEvent {
  phase: 'visit';
  screen: TelemetryScreen;
  source: TelemetryNavSource;
  surface: TelemetrySurface;
  order: number;
  visibleMs: number;
  /** False when the page was torn down while the screen was still visible; a visit ended by hiding is complete. */
  complete: boolean;
  runId: TelemetryRunId;
}

export const TELEMETRY_DISCOVERY_FEATURES = {
  bottom_nav: ['overview', 'activity', 'explore', 'me'],
  home_actions: ['overview', 'send', 'receive', 'earn', 'swap', 'markets'],
  receive_tile: ['funding']
} as const;

export type TelemetryEntryPoint = keyof typeof TELEMETRY_DISCOVERY_FEATURES;
export type TelemetryFeature = (typeof TELEMETRY_DISCOVERY_FEATURES)[TelemetryEntryPoint][number];
export const TELEMETRY_DISCOVERY_ACTIONS = ['exposed', 'selected'] as const;
export type TelemetryDiscoveryAction = (typeof TELEMETRY_DISCOVERY_ACTIONS)[number];

export function isDiscoveryFeature(entryPoint: unknown, feature: unknown): feature is TelemetryFeature {
  if (
    typeof entryPoint !== 'string' ||
    !Object.prototype.hasOwnProperty.call(TELEMETRY_DISCOVERY_FEATURES, entryPoint)
  ) {
    return false;
  }
  return (TELEMETRY_DISCOVERY_FEATURES[entryPoint as TelemetryEntryPoint] as readonly unknown[]).includes(feature);
}

export interface FeatureDiscoveryEvent {
  phase: 'discovery';
  feature: TelemetryFeature;
  entryPoint: TelemetryEntryPoint;
  discoveryAction: TelemetryDiscoveryAction;
  surface: TelemetrySurface;
  runId: TelemetryRunId;
}

export const TELEMETRY_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

export const TELEMETRY_PROGRESSION_FLOWS = ['send', 'fund'] as const;

export type TelemetryProgressionFlow = (typeof TELEMETRY_PROGRESSION_FLOWS)[number];

export const TELEMETRY_PROGRESSION_STEPS: Readonly<Record<TelemetryProgressionFlow, readonly TelemetryStep[]>> = {
  send: ['select_recipient', 'select_amount', 'select_route', 'review', 'submitting'],
  fund: ['select_amount', 'select_route', 'review', 'submitting', 'status']
};

export function isProgressionStep(flow: TelemetryFlow | undefined, step: TelemetryStep | undefined): boolean {
  if (flow !== 'send' && flow !== 'fund') return false;
  return step !== undefined && TELEMETRY_PROGRESSION_STEPS[flow].includes(step);
}

export const TELEMETRY_STEP_ACTIONS = ['continue', 'back', 'close', 'submit', 'retry', 'repeat', 'leave'] as const;

export type TelemetryStepAction = (typeof TELEMETRY_STEP_ACTIONS)[number];

export interface TaskStepEvent {
  phase: 'step';
  flow: TelemetryProgressionFlow;
  flowId: string;
  runId: TelemetryRunId;
  step: TelemetryStep;
  stepAction: TelemetryStepAction;
  order: number;
  visibleMs: number;
  complete: boolean;
}

export type TelemetryEvent =
  | FlowStartedEvent
  | FlowEndedEvent
  | OperationSettledEvent
  | ScreenVisitEvent
  | FeatureDiscoveryEvent
  | TaskStepEvent;

/** Derived in the background. Callers cannot supply these. */
export interface TelemetryContext {
  appVersion: string;
  platform: TelemetryPlatform;
  network: TelemetryNetwork;
}

export interface TelemetryWirePayload {
  phase: TelemetryEvent['phase'];
  /** Present on the two flow phases. Absent on `settled` and `visit`. */
  flow?: TelemetryFlow;
  /** Present on `settled`. Absent on the two flow phases. */
  operation?: TelemetryOperation;
  /** Pairs the two halves of a flow. A `settled` event has no pair — see above. */
  flowId?: string;
  runId: TelemetryRunId;
  result?: TelemetryResult;
  errorKind?: TelemetryErrorKind;
  durationMs?: number;
  step?: TelemetryStep;
  stepAction?: TelemetryStepAction;
  /** Present on `visit` only, with `navSource`, `surface`, `order` and `complete`. */
  screen?: TelemetryScreen;
  navSource?: TelemetryNavSource;
  surface?: TelemetrySurface;
  order?: number;
  complete?: boolean;
  feature?: TelemetryFeature;
  entryPoint?: TelemetryEntryPoint;
  discoveryAction?: TelemetryDiscoveryAction;
  appVersion: string;
  platform: TelemetryPlatform;
  network: TelemetryNetwork;
}
