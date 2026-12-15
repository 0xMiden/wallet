// The state machine of one rebalance flow. It is pure: the runner (rebalance.js) does the requests, sends the
// answers here as events, and asks `nextAction` what to do next. Each POST /admin/api/swap sends the same request;
// the Worker decides which transaction (reset, approve, swap) is next, so the machine follows the step of each answer.
import { ApiError, isSessionError } from './errors.js';

/** @typedef {'reset' | 'approve' | 'swap'} Step */
/** @typedef {'todo' | 'sending' | 'pending' | 'done' | 'skipped' | 'failed'} StepStatus */
/** @typedef {'pending' | 'succeeded' | 'reverted' | 'expired'} JobState */
/** @typedef {{ id: string, state: JobState, txHash: string }} Job */
/** @typedef {{ chainId: number, token: string, amountIn: string, minAmountOut: string }} SwapRequest */
/** @typedef {{ step: Step, status: StepStatus, jobId: string | null, txHash: string | null }} StepEntry */

/**
 * @typedef {object} FlowState
 * @property {'edit' | 'running' | 'done' | 'failed' | 'session'} phase
 * @property {StepEntry[]} steps
 * @property {SwapRequest | null} request The request of the confirmed quote. It does not change while the flow runs.
 * @property {{ id: string, txHash: string | null } | null} waitingFor A pending job of an earlier attempt (`409 busy`).
 * @property {ApiError | null} error
 * @property {Job | null} failedJob The reverted or expired job that stopped the flow.
 * @property {Job | null} finalJob The succeeded swap.
 * @property {boolean} needsQuote True after `quote_changed`: the page reads a new quote before the next confirm.
 * @property {boolean} pollTrouble True while the last status read failed. The runner reads again.
 */

/** @type {readonly Step[]} */
export const STEP_ORDER = ['reset', 'approve', 'swap'];

/**
 * @param {Step} step
 * @returns {StepEntry}
 */
function todo(step) {
  return { step, status: 'todo', jobId: null, txHash: null };
}

/**
 * A step that was handed to the runner but has no job: it is to do again.
 * @param {StepEntry[]} steps
 * @returns {StepEntry[]}
 */
function clearSending(steps) {
  return steps.map(entry => (entry.status === 'sending' ? { ...entry, status: 'todo' } : entry));
}

/** @returns {FlowState} */
export function initialFlow() {
  return {
    phase: 'edit',
    steps: [{ step: 'swap', status: 'todo', jobId: null, txHash: null }],
    request: null,
    waitingFor: null,
    error: null,
    failedJob: null,
    finalJob: null,
    needsQuote: false,
    pollTrouble: false
  };
}

/** @param {StepEntry[]} steps */
function orderSteps(steps) {
  return [...steps].sort((a, b) => STEP_ORDER.indexOf(a.step) - STEP_ORDER.indexOf(b.step));
}

/**
 * Mark the first step that is not finished as `sending`: the runner posts next.
 * @param {StepEntry[]} steps
 */
function sendNext(steps) {
  const index = steps.findIndex(entry => entry.status !== 'done' && entry.status !== 'skipped');
  return steps.map((entry, i) => (i === index ? { ...entry, status: 'sending' } : entry));
}

/**
 * @param {StepEntry[]} steps
 * @returns {StepEntry[]}
 */
function unsend(steps) {
  return steps.map(entry =>
    entry.status === 'sending' || entry.status === 'failed' ? { ...entry, status: 'todo', jobId: null } : entry
  );
}

/**
 * Apply the state of a job to its step, and move the flow on.
 * @param {FlowState} state
 * @param {number} index
 * @param {Job} job
 * @returns {FlowState}
 */
function applyJob(state, index, job) {
  const steps = state.steps.map((entry, i) => (i === index ? { ...entry, jobId: job.id, txHash: job.txHash } : entry));
  const entry = steps[index];
  switch (job.state) {
    case 'pending':
      steps[index] = { ...entry, status: 'pending' };
      return { ...state, steps, pollTrouble: false };
    case 'succeeded': {
      steps[index] = { ...entry, status: 'done' };
      if (entry.step === 'swap') return { ...state, steps, phase: 'done', finalJob: job, pollTrouble: false };
      return { ...state, steps: sendNext(steps), pollTrouble: false };
    }
    case 'reverted':
    case 'expired':
      steps[index] = { ...entry, status: 'failed' };
      return { ...state, steps, phase: 'failed', failedJob: job, pollTrouble: false };
    default:
      return state;
  }
}

/**
 * @typedef {{ type: 'quote', steps: Step[] }
 *   | { type: 'confirm', request: SwapRequest }
 *   | { type: 'posted', step: Step, job: Job }
 *   | { type: 'busy', id: string }
 *   | { type: 'status', job: Job }
 *   | { type: 'poll_failed' }
 *   | { type: 'error', error: unknown }
 *   | { type: 'restart' }} FlowEvent
 */

/**
 * @param {FlowState} state
 * @param {FlowEvent} event
 * @returns {FlowState}
 */
export function reduce(state, event) {
  switch (event.type) {
    case 'quote': {
      // A new quote sets the steps of the next confirm. Steps that this flow finished stay visible as done.
      if (state.phase !== 'edit' && state.phase !== 'failed') return state;
      const steps = STEP_ORDER.flatMap(step => {
        if (event.steps.includes(step)) return [todo(step)];
        const done = state.steps.find(entry => entry.step === step && entry.status === 'done');
        return done ? [done] : [];
      });
      return { ...state, steps, needsQuote: false };
    }
    case 'confirm': {
      if (state.phase !== 'edit' && state.phase !== 'failed') return state;
      if (state.needsQuote) return state;
      return {
        ...state,
        phase: 'running',
        request: event.request,
        steps: sendNext(unsend(state.steps)),
        waitingFor: null,
        error: null,
        failedJob: null,
        pollTrouble: false
      };
    }
    case 'posted': {
      if (state.phase !== 'running') return state;
      let steps = clearSending(state.steps);
      let index = steps.findIndex(entry => entry.step === event.step);
      if (index === -1) {
        steps = orderSteps([...steps, todo(event.step)]);
        index = steps.findIndex(entry => entry.step === event.step);
      }
      // The Worker went past a step: that step was not needed (for example, the allowance was already set).
      steps = steps.map((entry, i) => (i < index && entry.status === 'todo' ? { ...entry, status: 'skipped' } : entry));
      return applyJob({ ...state, steps }, index, event.job);
    }
    case 'busy': {
      if (state.phase !== 'running') return state;
      return { ...state, steps: clearSending(state.steps), waitingFor: { id: event.id, txHash: null } };
    }
    case 'status': {
      if (state.phase !== 'running') return state;
      const job = event.job;
      if (state.waitingFor && state.waitingFor.id === job.id) {
        if (job.state === 'pending') {
          return { ...state, waitingFor: { id: job.id, txHash: job.txHash }, pollTrouble: false };
        }
        // The earlier transaction is final. Send the request again: the Worker reads the chain and picks the step.
        return { ...state, waitingFor: null, steps: sendNext(state.steps), pollTrouble: false };
      }
      const index = state.steps.findIndex(entry => entry.jobId === job.id && entry.status === 'pending');
      if (index === -1) return state;
      return applyJob(state, index, job);
    }
    case 'poll_failed':
      return state.phase === 'running' ? { ...state, pollTrouble: true } : state;
    case 'error': {
      if (state.phase !== 'running' && state.phase !== 'edit') return state;
      const error = event.error instanceof ApiError ? event.error : new ApiError({ kind: 'shape' });
      if (isSessionError(error)) return { ...state, phase: 'session', error };
      const steps = clearSending(state.steps);
      if (error.code === 'quote_changed') return { ...state, phase: 'edit', steps, error, needsQuote: true };
      if (state.phase === 'edit') return { ...state, error };
      return { ...state, phase: 'failed', steps, error };
    }
    case 'restart':
      return state.phase === 'running' ? state : initialFlow();
    default:
      return state;
  }
}

/**
 * What the runner does next.
 * @param {FlowState} state
 * @returns {{ type: 'post' } | { type: 'poll', id: string } | null}
 */
export function nextAction(state) {
  if (state.phase !== 'running') return null;
  if (state.waitingFor) return { type: 'poll', id: state.waitingFor.id };
  const pending = state.steps.find(entry => entry.status === 'pending' && entry.jobId !== null);
  if (pending && pending.jobId !== null) return { type: 'poll', id: pending.jobId };
  if (state.steps.some(entry => entry.status === 'sending')) return { type: 'post' };
  return null;
}

/**
 * The step that the flow works on now, for the progress line and the flow bar.
 * @param {FlowState} state
 * @returns {StepEntry | null}
 */
export function activeStep(state) {
  return state.steps.find(entry => entry.status === 'sending' || entry.status === 'pending') ?? null;
}
