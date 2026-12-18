// The state machine of one gas bridge flow. It is pure: the runner (bridge-controller.ts) does the requests, sends the
// answers here as events, and asks `nextAction` what to do next. A bridge has two steps:
//   1. the transfer: the Worker sends the ETH of the relayer on Ethereum to the deposit address of NEAR Intents (a
//      Sender job on the source chain, read with GET /admin/api/swap/status);
//   2. the delivery: NEAR Intents delivers the native coin of the destination chain to the relayer (read with
//      GET /admin/api/bridge/status).
// The page sends POST /admin/api/bridge once for each confirm. The delivery is read only after the transfer is mined.
import type { BridgeRequest, BridgeResult, BridgeStatus, Job } from '../../lib/api';
import { ApiError, isSessionError } from '../../lib/errors';

export type BridgePhase = 'edit' | 'running' | 'done' | 'failed' | 'session';
/** `sending`: the bridge request is out. `pending`: the transfer is sent and not mined yet. */
export type TransferStatus = 'todo' | 'sending' | 'pending' | 'done' | 'failed';
/** `waiting`: NEAR Intents did not see the deposit yet. `processing`: the delivery runs. */
export type DeliveryStatus = 'todo' | 'waiting' | 'processing' | 'done' | 'refunded' | 'failed';

export interface TransferEntry {
  status: TransferStatus;
  jobId: string | null;
  txHash: string | null;
}

export interface DeliveryEntry {
  status: DeliveryStatus;
  /** True while the last status answer was `unknown`: the Worker could not read the state. The runner reads again. */
  unknown: boolean;
  /** The delivered amount in wei of the destination coin, when NEAR Intents reports it. */
  amountOut: string | null;
  /** The hash of the delivery on the destination chain, when NEAR Intents reports it. */
  txHash: string | null;
}

export interface BridgeFlow {
  phase: BridgePhase;
  /** The request of the confirmed quote. It does not change while the flow runs. */
  request: BridgeRequest | null;
  /** The deposit address that NEAR Intents gave for this bridge. Null before the answer of the bridge request. */
  depositAddress: string | null;
  /** The minimum of the deposit quote, in wei of the destination coin. Null before the answer. */
  minAmountOut: string | null;
  transfer: TransferEntry;
  delivery: DeliveryEntry;
  error: ApiError | null;
  /** The reverted or expired transfer that stopped the flow. */
  failedJob: Job | null;
  /**
   * True when the bridge request got no answer that the page can read. The Worker can have sent the transfer, so the
   * page says that it does not know.
   */
  outcomeUnknown: boolean;
  /** True after `quote_changed`: the page reads a new quote before the next confirm. */
  needsQuote: boolean;
  /** True while the last status read failed. The runner reads again. */
  pollTrouble: boolean;
}

export type BridgeEvent =
  | { type: 'quote' }
  | { type: 'confirm'; request: BridgeRequest }
  | { type: 'posted'; result: Pick<BridgeResult, 'depositAddress' | 'minAmountOut' | 'job'> }
  | { type: 'transfer'; job: Job }
  | { type: 'delivery'; status: BridgeStatus }
  | { type: 'poll_failed' }
  | { type: 'error'; error: unknown }
  | { type: 'restart' };

export type NextAction =
  | { type: 'post' }
  | { type: 'poll-transfer'; chainId: number; id: string }
  | { type: 'poll-delivery'; depositAddress: string }
  | null;

/** The step that the flow works on now. */
export type ActiveStep = 'transfer' | 'delivery' | null;

const TODO_TRANSFER: TransferEntry = { status: 'todo', jobId: null, txHash: null };
const TODO_DELIVERY: DeliveryEntry = { status: 'todo', unknown: false, amountOut: null, txHash: null };

export function initialFlow(): BridgeFlow {
  return {
    phase: 'edit',
    request: null,
    depositAddress: null,
    minAmountOut: null,
    transfer: TODO_TRANSFER,
    delivery: TODO_DELIVERY,
    error: null,
    failedJob: null,
    outcomeUnknown: false,
    needsQuote: false,
    pollTrouble: false
  };
}

function editable(state: BridgeFlow): boolean {
  return state.phase === 'edit' || state.phase === 'failed';
}

/** Apply the state of the transfer job, and move the flow on. */
function applyTransfer(state: BridgeFlow, job: Job): BridgeFlow {
  const transfer = { ...state.transfer, jobId: job.id, txHash: job.txHash };
  switch (job.state) {
    case 'pending':
      return { ...state, transfer: { ...transfer, status: 'pending' }, pollTrouble: false };
    case 'succeeded':
      // The deposit is on chain: NEAR Intents can see it now.
      return {
        ...state,
        transfer: { ...transfer, status: 'done' },
        delivery: { ...TODO_DELIVERY, status: 'waiting' },
        pollTrouble: false
      };
    case 'reverted':
    case 'expired':
      return {
        ...state,
        phase: 'failed',
        transfer: { ...transfer, status: 'failed' },
        failedJob: job,
        pollTrouble: false
      };
    default:
      return state;
  }
}

/** Apply a status answer of NEAR Intents to the delivery. */
function applyDelivery(state: BridgeFlow, status: BridgeStatus): BridgeFlow {
  const reported = {
    amountOut: status.amountOut ?? state.delivery.amountOut,
    txHash: status.destinationTxHash ?? state.delivery.txHash
  };
  switch (status.state) {
    case 'waiting':
    case 'processing':
      return { ...state, delivery: { ...reported, status: status.state, unknown: false }, pollTrouble: false };
    case 'delivered':
      return { ...state, phase: 'done', delivery: { ...reported, status: 'done', unknown: false }, pollTrouble: false };
    case 'refunded':
    case 'failed':
      return {
        ...state,
        phase: 'failed',
        delivery: { ...reported, status: status.state, unknown: false },
        pollTrouble: false
      };
    default:
      // `unknown`: keep the last known state, and read again.
      return { ...state, delivery: { ...state.delivery, ...reported, unknown: true }, pollTrouble: false };
  }
}

/** The state after a failed request of the flow. */
function applyError(state: BridgeFlow, failure: unknown): BridgeFlow {
  const error = failure instanceof ApiError ? failure : new ApiError({ kind: 'shape' });
  if (isSessionError(error)) return { ...state, phase: 'session', error };
  if (state.phase === 'edit') return { ...state, error };
  // The bridge request failed: the Sender did not get the transfer, unless the answer was lost.
  const posting = state.transfer.status === 'sending';
  const transfer: TransferEntry = posting ? { ...state.transfer, status: 'todo' } : state.transfer;
  if (posting && error.code === 'quote_changed') return { ...state, phase: 'edit', transfer, error, needsQuote: true };
  const unknown = posting && (error.kind === 'network' || error.kind === 'shape');
  return { ...state, phase: 'failed', transfer, error, outcomeUnknown: unknown };
}

export function reduce(state: BridgeFlow, event: BridgeEvent): BridgeFlow {
  switch (event.type) {
    case 'quote':
      return editable(state) && state.needsQuote ? { ...state, needsQuote: false } : state;
    case 'confirm':
      if (!editable(state) || state.needsQuote) return state;
      return {
        ...initialFlow(),
        phase: 'running',
        request: event.request,
        transfer: { ...TODO_TRANSFER, status: 'sending' }
      };
    case 'posted': {
      if (state.phase !== 'running' || state.transfer.status !== 'sending') return state;
      const { depositAddress, minAmountOut, job } = event.result;
      return applyTransfer({ ...state, depositAddress, minAmountOut }, job);
    }
    case 'transfer': {
      const { transfer } = state;
      if (state.phase !== 'running' || transfer.status !== 'pending' || transfer.jobId !== event.job.id) return state;
      return applyTransfer(state, event.job);
    }
    case 'delivery': {
      if (state.phase !== 'running' || state.transfer.status !== 'done' || state.depositAddress === null) return state;
      if (event.status.depositAddress.toLowerCase() !== state.depositAddress.toLowerCase()) return state;
      return applyDelivery(state, event.status);
    }
    case 'poll_failed':
      return state.phase === 'running' ? { ...state, pollTrouble: true } : state;
    case 'error':
      if (state.phase !== 'running' && state.phase !== 'edit') return state;
      return applyError(state, event.error);
    case 'restart':
      return state.phase === 'running' ? state : initialFlow();
    default:
      return state;
  }
}

/** What the runner does next. */
export function nextAction(state: BridgeFlow): NextAction {
  if (state.phase !== 'running' || state.request === null) return null;
  const { transfer } = state;
  switch (transfer.status) {
    case 'sending':
      return { type: 'post' };
    case 'pending':
      if (transfer.jobId === null) return null;
      return { type: 'poll-transfer', chainId: state.request.fromChainId, id: transfer.jobId };
    case 'done':
      return state.depositAddress === null ? null : { type: 'poll-delivery', depositAddress: state.depositAddress };
    default:
      return null;
  }
}

/** The step that the flow works on now, for the progress line and the flow bar. */
export function activeStep(state: BridgeFlow): ActiveStep {
  if (state.phase !== 'running') return null;
  switch (state.transfer.status) {
    case 'sending':
    case 'pending':
      return 'transfer';
    case 'done':
      return 'delivery';
    default:
      return null;
  }
}
