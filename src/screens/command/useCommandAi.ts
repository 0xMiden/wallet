import { useCallback, useEffect, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { CommandAiClientError, compileCommandPrompt, type CommandAiErrorCode } from 'lib/command-ai/client';
import { type COMMAND_HELP_TOPICS, containsCommandSecret } from 'lib/command-ai/help';
import { executeLocalLedgerQuery, type LocalQueryResult } from 'lib/command-ai/local-query';
import {
  applyChipSelection,
  compileOutputToResolution,
  createClarificationSnapshot,
  resolveDraftToAction,
  type ClarificationChip,
  type CommandPrefillHandoff,
  type EarnSubjectSummary,
  type HydratedIntentDraft,
  type OrchestratorResolution
} from 'lib/command-ai/orchestrator';
import { loadPerformance, type PerformanceResult } from 'lib/command-ai/performance';
import {
  mergeRedactionMaps,
  redactPrompt,
  verifyProvenance,
  type RedactedKind,
  type RedactionMap
} from 'lib/command-ai/redactor';
import { COMMAND_AI_MAX_TEXT_CHARS, type AiCompilerOutput } from 'lib/command-ai/schema';
import type { TokenBalanceData } from 'lib/miden/front/balance';
import type { AccountScope } from 'lib/miden-chain/account-scope';
import type { TokenPrices } from 'lib/prices';

import { useCommandAiWalletData } from './command-ai-context';
import type { CommandAiPlanControls } from './command-ai-plan';
import type { CommandAction } from './command-routes';

export type CommandAiTurn = { id: string; role: 'user' | 'assistant' } & (
  | { text: string }
  | { performance: PerformanceResult }
);

export type CommandAiState =
  | { kind: 'idle' }
  | {
      kind: 'clarifying';
      slot: string;
      questionKey: string;
      questionParams?: Record<string, string>;
      chips: ClarificationChip[];
      draft: HydratedIntentDraft;
      map: RedactionMap;
      allowedOptionIds: string[];
      redactedKinds: RedactedKind[];
    }
  | { kind: 'query_result'; result: LocalQueryResult; redactedKinds: RedactedKind[] }
  | { kind: 'performance_result'; result: PerformanceResult; redactedKinds: RedactedKind[] }
  | {
      kind: 'error';
      messageKey: string;
      messageParams?: Record<string, string>;
      fallbackAction?: CommandAction;
      redactedKinds: RedactedKind[];
    };

function clientErrorToMessageKey(code: CommandAiErrorCode): string {
  switch (code) {
    case 'unconfigured':
      return 'commandAiUnconfigured';
    case 'rate_limited':
      return 'commandAiRateLimited';
    case 'invalid_response':
      return 'commandAiInvalidModelOutput';
    default:
      return 'commandAiServiceUnavailable';
  }
}

export interface CommandAiOptions {
  scope: AccountScope;
  assets: readonly TokenBalanceData[];
  tokenPrices: TokenPrices;
  /** Opens the filled-in screen of a finished request. The helper itself never moves money. */
  openHandoff: (handoff: CommandPrefillHandoff) => void;
  /** Takes a request of several steps. Without it only the first step opens. */
  planCtx: Pick<CommandAiPlanControls, 'plan' | 'startPlan' | 'dismissPlan'> | null;
}

/**
 * One conversation with the assistant: the typed request, the question it asks back, and the answer. Command's bar
 * and the phone's helper both draw it.
 */
export function useCommandAi({ scope, assets, tokenPrices, openHandoff, planCtx }: CommandAiOptions) {
  const { t } = useTranslation();
  const { contacts, heldNicheTickers, getWalletContext, loadEarnPositions } = useCommandAiWalletData(
    scope,
    assets,
    tokenPrices
  );

  const [input, setInput] = useState('');
  const [state, setState] = useState<CommandAiState>({ kind: 'idle' });
  const [pendingKinds, setPendingKinds] = useState<RedactedKind[] | null>(null);
  const [helpAnswer, setHelpAnswer] = useState<Extract<AiCompilerOutput, { op: 'explain' }> | 'topics' | null>(null);
  const plan = planCtx?.plan;
  const [requestFailure, setRequestFailure] = useState<{
    error: Extract<CommandAiState, { kind: 'error' }>;
    state: CommandAiState;
    plan: typeof plan;
  } | null>(null);
  const requestError = requestFailure?.state === state && requestFailure.plan === plan ? requestFailure.error : null;
  const errorState = requestError ?? (state.kind === 'error' ? state : null);
  const [turns, setTurns] = useState<CommandAiTurn[]>([]);
  const activeAbortRef = useRef<AbortController | null>(null);
  const chipRequestRef = useRef(0);
  const mountedRef = useRef(true);
  const scopeKeyRef = useRef(`${scope.accountId}|${scope.network}|${scope.rpcUrl}`);
  scopeKeyRef.current = `${scope.accountId}|${scope.network}|${scope.rpcUrl}`;
  const stateRef = useRef(state);
  stateRef.current = state;
  // A request that outlives the view must not apply its result or navigate.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      chipRequestRef.current += 1;
      activeAbortRef.current?.abort();
    };
  }, []);

  const applyResolution = useCallback(
    (resolution: OrchestratorResolution, redactedKinds: RedactedKind[], earnPositions: EarnSubjectSummary[] = []) => {
      if (resolution.kind === 'plan') {
        setState({ kind: 'idle' });
        setInput('');
        if (planCtx) {
          planCtx.startPlan(resolution.steps, resolution.map, redactedKinds, getWalletContext(earnPositions));
          return;
        }
        const firstStep = resolution.steps[0];
        if (firstStep) {
          applyResolution(
            resolveDraftToAction(firstStep, resolution.map, getWalletContext(earnPositions)),
            redactedKinds
          );
        }
        return;
      }

      if (resolution.kind === 'handoff') {
        setState({ kind: 'idle' });
        setInput('');
        openHandoff(resolution.handoff);
        return;
      }

      if (resolution.kind === 'clarifying') {
        const questionText = t(resolution.questionKey, resolution.questionParams);
        setTurns(prev => [...prev.slice(-7), { id: `a-${Date.now()}`, role: 'assistant', text: questionText }]);
        setState({
          kind: 'clarifying',
          slot: resolution.slot,
          questionKey: resolution.questionKey,
          questionParams: resolution.questionParams,
          chips: resolution.chips,
          draft: resolution.draft,
          map: resolution.map,
          allowedOptionIds: resolution.allowedOptionIds,
          redactedKinds
        });
        setInput('');
        return;
      }

      if (resolution.kind === 'cancelled') {
        planCtx?.dismissPlan();
        setState({ kind: 'idle' });
        setInput('');
        return;
      }

      if (resolution.kind === 'error') {
        const msg = t(resolution.messageKey, resolution.messageParams);
        setTurns(prev => [...prev.slice(-7), { id: `e-${Date.now()}`, role: 'assistant', text: msg }]);
        setState({
          kind: 'error',
          messageKey: resolution.messageKey,
          messageParams: resolution.messageParams,
          fallbackAction: resolution.fallbackAction,
          redactedKinds
        });
      }
    },
    [openHandoff, getWalletContext, planCtx, t]
  );

  const dismiss = useCallback(() => {
    chipRequestRef.current += 1;
    activeAbortRef.current?.abort();
    activeAbortRef.current = null;
    setPendingKinds(null);
    setState({ kind: 'idle' });
  }, []);

  const handleChipClick = useCallback(
    (chip: ClarificationChip) => {
      if (state.kind !== 'clarifying' || pendingKinds !== null) return;
      const run = (positions: EarnSubjectSummary[] = []) => {
        const nextResolution = applyChipSelection(
          {
            kind: 'clarifying',
            slot: state.slot,
            questionKey: state.questionKey,
            questionParams: state.questionParams,
            chips: state.chips,
            draft: state.draft,
            map: state.map,
            allowedOptionIds: state.allowedOptionIds
          },
          chip,
          getWalletContext(positions)
        );
        applyResolution(nextResolution, state.redactedKinds);
      };
      if (state.draft.action === 'earn' && state.draft.earnOp === 'withdraw') {
        const reqId = ++chipRequestRef.current;
        const startScope = scopeKeyRef.current;
        const startState = state;
        void loadEarnPositions().then(positions => {
          if (
            !mountedRef.current ||
            chipRequestRef.current !== reqId ||
            scopeKeyRef.current !== startScope ||
            stateRef.current !== startState
          ) {
            return;
          }
          run(positions);
        });
        return;
      }
      run();
    },
    [state, pendingKinds, getWalletContext, loadEarnPositions, applyResolution]
  );

  const submitPrompt = useCallback(
    async (prompt: string, topic?: keyof typeof COMMAND_HELP_TOPICS) => {
      if (!prompt || activeAbortRef.current) return;
      const helpOnly = topic !== undefined;
      const setRequestError = (error: Extract<CommandAiState, { kind: 'error' }> | null) => {
        const nextState: CommandAiState = error && state.kind === 'error' ? { kind: 'idle' } : state;
        if (nextState !== state) setState(nextState);
        setRequestFailure(error && { error, state: nextState, plan: planCtx?.plan });
      };
      if (prompt.length > COMMAND_AI_MAX_TEXT_CHARS) {
        setRequestError({
          kind: 'error',
          messageKey: 'commandAiInputTooLong',
          messageParams: { limit: String(COMMAND_AI_MAX_TEXT_CHARS) },
          redactedKinds: []
        });
        return;
      }
      const raw = prompt.trim();
      if (!raw) return;
      if (containsCommandSecret(raw)) {
        setRequestError({ kind: 'error', messageKey: 'commandAiHelpSecret', redactedKinds: [] });
        setInput('');
        return;
      }

      const previousClarifying = state.kind === 'clarifying' ? state : undefined;
      const controller = new AbortController();
      chipRequestRef.current += 1;
      activeAbortRef.current = controller;

      const redaction = redactPrompt(raw, { contacts, heldNicheTickers });
      const activeMap = previousClarifying ? mergeRedactionMaps(previousClarifying.map, redaction.map) : redaction.map;
      const redactedKinds = redaction.redactedTokensSummary;

      setTurns(prev => [...prev.slice(-7), { id: `u-${Date.now()}`, role: 'user', text: raw }]);
      setPendingKinds(redactedKinds);

      try {
        const helpContext = topic ?? (helpAnswer === 'topics' ? null : (helpAnswer?.topic ?? null));
        const snapshot =
          !helpOnly && previousClarifying
            ? createClarificationSnapshot(
                previousClarifying.draft,
                previousClarifying.slot,
                previousClarifying.allowedOptionIds
              )
            : undefined;
        const output = await compileCommandPrompt({
          redactedText: redaction.redactedText,
          helpContext,
          ...(snapshot ? { snapshot } : {}),
          signal: controller.signal
        });
        if (controller.signal.aborted) return;
        setRequestError(null);
        if (output.op === 'explain') {
          if (topic !== undefined && output.topic !== topic) {
            throw new CommandAiClientError('invalid_response', 'The service returned a different help topic');
          }
          if (state.kind === 'error') setState({ kind: 'idle' });
          setHelpAnswer(output);
          if (!helpOnly) setInput(current => (current.trim() === raw ? '' : current));
          return;
        }
        if (helpOnly) throw new CommandAiClientError('invalid_response', 'The service did not return an explanation');
        if (previousClarifying && output.op === 'unsupported') {
          setRequestError({ kind: 'error', messageKey: 'commandAiUnsupported', redactedKinds });
          return;
        }

        if (output.op === 'query_ledger') {
          if (!verifyProvenance(output, redaction.map)) {
            setHelpAnswer(null);
            setState({
              kind: 'error',
              messageKey: 'commandAiInvalidModelOutput',
              redactedKinds
            });
            return;
          }
          const result = await executeLocalLedgerQuery(output, {
            accountId: scope.accountId,
            balances: assets,
            tokenPrices,
            map: redaction.map
          });
          if (controller.signal.aborted) return;
          planCtx?.dismissPlan();
          setHelpAnswer(null);
          setTurns(prev => [...prev.slice(-7), { id: `q-${Date.now()}`, role: 'assistant', text: result.summaryText }]);
          setState({ kind: 'query_result', result, redactedKinds });
          setInput('');
          return;
        }

        if (output.op === 'query_performance') {
          if (!verifyProvenance(output, redaction.map)) {
            setHelpAnswer(null);
            setState({ kind: 'error', messageKey: 'commandAiInvalidModelOutput', redactedKinds });
            return;
          }
          const result = await loadPerformance(output, {
            scope,
            balances: assets,
            tokenPrices,
            map: redaction.map
          });
          if (controller.signal.aborted) return;
          planCtx?.dismissPlan();
          setHelpAnswer(null);
          setTurns(prev => [...prev.slice(-7), { id: `p-${Date.now()}`, role: 'assistant', performance: result }]);
          setState({ kind: 'performance_result', result, redactedKinds });
          setInput('');
          return;
        }

        const isEarnWithdraw =
          (output.op === 'set_intent' && output.action === 'earn' && output.earn_op === 'withdraw') ||
          (output.op === 'set_plan' && output.steps.some(s => s.action === 'earn' && s.earn_op === 'withdraw')) ||
          (output.op === 'patch_slots' &&
            (output.patch.earn_op === 'withdraw' || previousClarifying?.draft.earnOp === 'withdraw') &&
            (output.patch.action === 'earn' || previousClarifying?.draft.action === 'earn'));
        const earnPositions = isEarnWithdraw ? await loadEarnPositions() : [];
        if (controller.signal.aborted) return;
        setHelpAnswer(null);

        const effectiveMap = output.op === 'patch_slots' ? activeMap : redaction.map;
        const resolution = compileOutputToResolution(
          output,
          effectiveMap,
          getWalletContext(earnPositions),
          output.op === 'patch_slots' ? previousClarifying?.draft : undefined
        );
        applyResolution(resolution, redactedKinds, earnPositions);
        if (output.op !== 'set_plan' && resolution.kind !== 'cancelled') {
          planCtx?.dismissPlan();
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        const messageKey =
          error instanceof CommandAiClientError ? clientErrorToMessageKey(error.code) : 'commandAiServiceUnavailable';
        setRequestError({
          kind: 'error',
          messageKey,
          fallbackAction: helpOnly ? undefined : previousClarifying?.draft.action,
          redactedKinds
        });
      } finally {
        if (activeAbortRef.current === controller) {
          activeAbortRef.current = null;
          setPendingKinds(null);
        }
      }
    },
    [
      state,
      helpAnswer,
      contacts,
      heldNicheTickers,
      scope,
      assets,
      tokenPrices,
      loadEarnPositions,
      planCtx,
      getWalletContext,
      applyResolution
    ]
  );

  return {
    input,
    setInput,
    state,
    turns,
    helpAnswer,
    setHelpAnswer,
    pendingKinds,
    busy: pendingKinds !== null,
    requestError,
    errorState,
    clearRequestError: () => setRequestFailure(null),
    applyResolution,
    submitPrompt,
    handleChipClick,
    dismiss,
    getWalletContext,
    loadEarnPositions
  };
}
