import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { beginFlow, classifyError, FlowHandle } from 'lib/telemetry';
import { reportTelemetryEvent } from 'lib/telemetry/report-flow';
import {
  attachStepProgressionLifecycle,
  isDocumentHidden,
  startVisibleDwellTimer,
  VisibleDwellTimer
} from 'lib/telemetry/step-lifecycle';
import { createStepProgressionTracker, StepProgressionTracker } from 'lib/telemetry/step-progression';
import { TelemetryStep, TelemetryStepAction } from 'lib/telemetry/types';

/**
 * Wraps one deposit attempt, passing its result — or its error — straight back
 * through, so the bridge screen's own error handling is untouched.
 */
export type ReportDeposit = <T>(attempt: () => Promise<T>, isCurrent?: () => boolean) => Promise<T>;

export interface FundFlowTelemetry {
  reportDeposit: ReportDeposit;
  enterStep: (step: TelemetryStep) => void;
  transitionStep: (action: TelemetryStepAction, nextStep?: TelemetryStep) => void;
  recordActionWithoutProgress: () => void;
  recordRetry: () => void;
}

function attachTrackerForFlow(flow: FlowHandle | null | undefined): {
  tracker: StepProgressionTracker | null;
  detach: (() => void) | null;
} {
  if (
    !flow ||
    typeof flow.flowId !== 'string' ||
    flow.flowId.length === 0 ||
    typeof flow.runId !== 'string' ||
    flow.runId.length === 0
  ) {
    return { tracker: null, detach: null };
  }
  const tracker = createStepProgressionTracker({
    flow: 'fund',
    flowId: flow.flowId,
    runId: flow.runId,
    initiallyVisible: !isDocumentHidden(),
    emit: reportTelemetryEvent
  });
  return { tracker, detach: attachStepProgressionLifecycle(tracker) };
}

/**
 * Reports funding the wallet as a `fund` flow plus closed step progression.
 *
 * Scope: one flow per attempt to fund, begun on entry to the bridge-deposit
 * surface — so connecting a wallet, picking a token, and walking away mid-quote
 * are all visible as abandonment, which is where this flow actually loses
 * people. It ends at the outcome of the deposit submission.
 *
 * A relay deposit completes when its transfer is accepted and tracked. A NEAR
 * deposit completes when its deposit address and tracking row are saved. A
 * failed submission settles the flow as errored, and the next tap begins a
 * fresh attempt.
 */
export function useFundFlow() {
  const flowRef = useRef<FlowHandle | null>(null);
  const trackerRef = useRef<StepProgressionTracker | null>(null);
  const detachRef = useRef<(() => void) | null>(null);
  const hasFailedAttemptRef = useRef(false);
  const pendingStepRef = useRef<TelemetryStep | null>(null);
  const activeDepositTokenRef = useRef(0);
  const postFailureDwellRef = useRef<VisibleDwellTimer | null>(null);
  const depositRetainsRef = useRef({ count: 0 });
  const [depositRetained, setDepositRetained] = useState(false);

  const retainDepositAttempt = useCallback(() => {
    const owner = depositRetainsRef.current;
    owner.count += 1;
    if (owner.count === 1) setDepositRetained(true);
    let retained = true;
    return () => {
      if (!retained) return;
      retained = false;
      owner.count -= 1;
      if (owner.count === 0 && depositRetainsRef.current === owner) setDepositRetained(false);
    };
  }, []);

  useEffect(() => {
    const initialFlow = beginFlow('fund');
    flowRef.current = initialFlow ?? null;
    const { tracker, detach } = attachTrackerForFlow(initialFlow);
    trackerRef.current = tracker;
    detachRef.current = detach;
    if (pendingStepRef.current !== null) {
      const step = pendingStepRef.current;
      pendingStepRef.current = null;
      flowRef.current?.step?.(step);
      tracker?.enter(step);
    }
    return () => {
      depositRetainsRef.current = { count: 0 };
      activeDepositTokenRef.current += 1;
      pendingStepRef.current = null;
      hasFailedAttemptRef.current = false;
      postFailureDwellRef.current?.cancel();
      postFailureDwellRef.current = null;
      detachRef.current?.();
      detachRef.current = null;
      trackerRef.current?.finish('leave');
      trackerRef.current = null;
      flowRef.current?.cancel();
      flowRef.current = null;
    };
  }, []);

  const enterStep = useCallback((step: TelemetryStep) => {
    if (!trackerRef.current) {
      pendingStepRef.current = step;
      flowRef.current?.step?.(step);
      return;
    }
    pendingStepRef.current = null;
    if (trackerRef.current.currentStep() !== null) return;
    flowRef.current?.step?.(step);
    trackerRef.current.enter(step);
  }, []);

  const transitionStep = useCallback((action: TelemetryStepAction, nextStep?: TelemetryStep) => {
    activeDepositTokenRef.current += 1;
    if (!flowRef.current) {
      postFailureDwellRef.current?.cancel();
      postFailureDwellRef.current = null;
      if (trackerRef.current) {
        detachRef.current?.();
        detachRef.current = null;
        trackerRef.current.finish(action);
        trackerRef.current = null;
      }
      hasFailedAttemptRef.current = false;
      if (nextStep === undefined) return;
      const nextFlow = beginFlow('fund') ?? null;
      flowRef.current = nextFlow;
      const next = attachTrackerForFlow(nextFlow);
      trackerRef.current = next.tracker;
      detachRef.current = next.detach;
      nextFlow?.step?.(nextStep);
      next.tracker?.enter(nextStep);
      return;
    }
    if (nextStep !== undefined) flowRef.current.step?.(nextStep);
    trackerRef.current?.transition(action, nextStep);
  }, []);

  const recordActionWithoutProgress = useCallback(() => {
    trackerRef.current?.recordActionWithoutProgress();
  }, []);

  const recordRetry = useCallback(() => {
    trackerRef.current?.recordRetry();
  }, []);

  const settleDepositAttempt = useCallback<ReportDeposit>(async (attempt, isCurrent) => {
    const wasRetry = hasFailedAttemptRef.current;
    let flow = flowRef.current;
    let activeTracker = trackerRef.current;
    if (!flow) {
      const carriedVisibleMs = postFailureDwellRef.current?.consume() ?? 0;
      postFailureDwellRef.current = null;
      if (trackerRef.current) {
        detachRef.current?.();
        detachRef.current = null;
        trackerRef.current.finish('leave');
        trackerRef.current = null;
      }
      flow = beginFlow('fund') ?? null;
      flowRef.current = flow;
      const next = attachTrackerForFlow(flow);
      activeTracker = next.tracker;
      trackerRef.current = next.tracker;
      detachRef.current = next.detach;
      if (activeTracker) {
        activeTracker.enter('review', carriedVisibleMs);
      }
    } else {
      postFailureDwellRef.current?.cancel();
      postFailureDwellRef.current = null;
    }

    hasFailedAttemptRef.current = false;
    flow?.step?.('submitting');
    if (activeTracker) {
      activeTracker.transition(wasRetry ? 'retry' : 'submit', 'submitting');
    }

    const depositToken = activeDepositTokenRef.current + 1;
    activeDepositTokenRef.current = depositToken;

    const takeCurrentFlow = () => {
      // A leave or a newer attempt already owns the flow's outcome.
      if (!flow || flowRef.current !== flow || activeDepositTokenRef.current !== depositToken) return null;
      flowRef.current = null;
      if (isCurrent?.() !== false) return flow;

      if (trackerRef.current === activeTracker) {
        detachRef.current?.();
        detachRef.current = null;
        activeTracker?.finish('leave');
        trackerRef.current = null;
      }
      flow.cancel();
      return null;
    };

    try {
      const result = await attempt();
      const completedFlow = takeCurrentFlow();
      if (completedFlow) {
        if (trackerRef.current === activeTracker) activeTracker?.transition('continue');
        completedFlow.complete();
      }
      return result;
    } catch (err) {
      const failedFlow = takeCurrentFlow();
      if (failedFlow) {
        hasFailedAttemptRef.current = true;
        if (trackerRef.current === activeTracker) {
          detachRef.current?.();
          detachRef.current = null;
          activeTracker?.finish('leave');
          trackerRef.current = null;
        }
        failedFlow.fail(classifyError(err));
        postFailureDwellRef.current = startVisibleDwellTimer();
      }
      throw err;
    }
  }, []);

  const reportDeposit = useCallback<ReportDeposit>(
    async (attempt, isCurrent) => {
      const release = retainDepositAttempt();
      try {
        return await settleDepositAttempt(attempt, isCurrent);
      } finally {
        release();
      }
    },
    [retainDepositAttempt, settleDepositAttempt]
  );

  return useMemo(
    () => ({
      reportDeposit,
      enterStep,
      transitionStep,
      recordActionWithoutProgress,
      recordRetry,
      retainDepositAttempt,
      depositRetained
    }),
    [
      depositRetained,
      enterStep,
      recordActionWithoutProgress,
      recordRetry,
      reportDeposit,
      retainDepositAttempt,
      transitionStep
    ]
  );
}

export function useFundTelemetry(): ReportDeposit {
  return useFundFlow().reportDeposit;
}
