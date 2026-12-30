import React, { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import * as Dialog from '@radix-ui/react-dialog';
import { AnimatePresence, motion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { BreadMark } from 'components/ui/BreadMark';
import { CardStage, carrySource, GrowingCard, type CarrySource } from 'components/ui/GrowingCard';
import { IconButton } from 'components/ui/IconButton';
import { ListGroup } from 'components/ui/ListGroup';
import { ListRow } from 'components/ui/ListRow';
import { outlineSurfaceClassName } from 'components/ui/surfaces';
import { WaveDots } from 'components/ui/WaveDots';
import { durations, usePreset, useSprings } from 'lib/animation';
import { COMMAND_HELP_TOPICS } from 'lib/command-ai/help';
import {
  resolveDraftToAction,
  type CommandPrefillHandoff,
  type HydratedIntentDraft
} from 'lib/command-ai/orchestrator';
import type { RedactedKind, RedactionMap } from 'lib/command-ai/redactor';
import { useOverlayScreenKey } from 'lib/e2e/useOverlayScreenKey';
import { isSwapEnabled } from 'lib/feature-flags';
import { useAccount } from 'lib/miden/front';
import { getDefaultSwapPair } from 'lib/miden/swap/tokens';
import type { AccountScope } from 'lib/miden-chain/account-scope';
import { getEffectiveNetworkName, getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { hapticLight } from 'lib/mobile/haptics';
import { useSpeechInput } from 'lib/mobile/speech-input';
import { useCloseOnBack } from 'lib/mobile/useCloseOnBack';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';

import { stepDisplayLabels } from './command-ai-plan';
import { CommandAiChip } from './CommandAiChip';
import { PerformanceAnswer, performanceTitle } from './CommandAiPerformance';
import { COMMAND_DESTINATIONS } from './CommandDock';
import { openCompactHandoff } from './compact-handoff';
import { useCommandAi } from './useCommandAi';
import { useCommandPortfolio } from './useCommandPortfolio';

/** A request of several steps. It outlives the card, so tapping the button again brings back what is left to do. */
interface HelperPlan {
  steps: HydratedIntentDraft[];
  opened: number[];
  map: RedactionMap;
  redactedKinds: RedactedKind[];
}

/** Command's error texts point at its own forms, which the phone's card does not have. */
const COMPACT_ERRORS: Record<string, string> = {
  commandAiUnconfigured: 'helperUnavailable',
  commandAiServiceUnavailable: 'helperUnavailable',
  commandAiInvalidModelOutput: 'helperUnclear'
};

/** A request can be longer than the row's one line. */
const wrap = (text: string) => (
  <span data-asks className="whitespace-normal">
    {text}
  </span>
);

/** Content that arrives after the line it answers. */
const Arrive: FC<{ delay?: number; className?: string; children: React.ReactNode }> = ({
  delay = 0,
  className,
  children
}) => {
  const springs = useSprings();
  return (
    <motion.div
      className={className}
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ ...springs.standard, delay }}
    >
      {children}
    </motion.div>
  );
};

const HelperRows: FC<{ children: React.ReactNode }> = ({ children }) => (
  <ListGroup surface="plain">{children}</ListGroup>
);

const HelperCard: FC<{
  open: boolean;
  scope: AccountScope;
  scopeKey: string;
  plan: HelperPlan | null;
  setPlan: (plan: HelperPlan | null) => void;
  onClose: () => void;
  /** Leaves the card for a page: it grows into the page that `open` navigates to. */
  onOpenPage: (open: () => void) => void;
  leaveTo: React.RefObject<'button' | 'page'>;
  button: HTMLElement;
  onShown: (shown: boolean) => void;
}> = ({ open, scope, scopeKey, plan, setPlan, onClose, onOpenPage, leaveTo, button, onShown }) => {
  const { t } = useTranslation();
  const portfolio = useCommandPortfolio(scope);
  const inputRef = useRef<HTMLInputElement>(null);
  const fade = usePreset('fade');
  // Where the question was before it became the card's heading: the row tapped, or the field it was typed in.
  const carryFrom = useRef<CarrySource | null>(null);
  const [heardNothing, setHeardNothing] = useState(false);
  const [swapBlocked, setSwapBlocked] = useState(false);

  const walletRef = useRef<ReturnType<typeof useCommandAi>['getWalletContext'] | null>(null);
  const openHandoff = useCallback(
    (handoff: CommandPrefillHandoff) => {
      if (handoff.action === 'swap' && !isSwapEnabled()) {
        setSwapBlocked(true);
        return;
      }
      const wallet = walletRef.current?.();
      if (wallet) onOpenPage(() => openCompactHandoff(handoff, wallet));
    },
    [onOpenPage]
  );
  const planCtx = useMemo(
    () => ({
      plan: null,
      startPlan: (steps: HydratedIntentDraft[], map: RedactionMap, redactedKinds: RedactedKind[]) =>
        setPlan({ steps, opened: [], map, redactedKinds }),
      dismissPlan: () => setPlan(null)
    }),
    [setPlan]
  );
  const ai = useCommandAi({
    scope,
    assets: portfolio.actionBalances,
    tokenPrices: portfolio.livePrices,
    openHandoff,
    planCtx
  });
  walletRef.current = ai.getWalletContext;

  const carryRow = (text: string) => {
    const rows = inputRef.current?.closest('[role="dialog"]')?.querySelectorAll<HTMLElement>('[data-asks]') ?? [];
    const row = [...rows].find(element => element.textContent === text);
    carryFrom.current = row ? carrySource(row) : null;
  };
  const ask = (text: string) => {
    setHeardNothing(false);
    setSwapBlocked(false);
    speech.clearError();
    inputRef.current?.blur();
    void ai.submitPrompt(text);
  };
  const speech = useSpeechInput(open, text => {
    if (!open) return;
    if (text.trim()) ask(text);
    else setHeardNothing(true);
  });

  const openingStepRef = useRef(false);
  const mountedRef = useRef(true);
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const planRef = useRef(plan);
  planRef.current = plan;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const openStep = async (index: number) => {
    const step = plan?.steps[index];
    if (!plan || !step || openingStepRef.current) return;
    openingStepRef.current = true;
    const activePlan = plan;
    const scopeKeyAtStart = scopeKey;
    try {
      const positions = step.action === 'earn' && step.earnOp === 'withdraw' ? await ai.loadEarnPositions() : [];
      if (!mountedRef.current || scopeKeyRef.current !== scopeKeyAtStart || planRef.current !== activePlan) return;
      const resolution = resolveDraftToAction(step, activePlan.map, ai.getWalletContext(positions));
      if (resolution.kind === 'handoff' && resolution.handoff.action === 'swap' && !isSwapEnabled()) {
        setSwapBlocked(true);
        return;
      }
      ai.applyResolution(resolution, activePlan.redactedKinds);
      if (resolution.kind === 'handoff') {
        const opened = [...activePlan.opened, index];
        setPlan(activePlan.steps.every((_, at) => opened.includes(at)) ? null : { ...activePlan, opened });
      }
    } finally {
      openingStepRef.current = false;
    }
  };

  const { state, errorState, busy } = ai;
  useUserVisibleError(errorState ? 'raw_command_ai_failed' : null, 'inline');
  const lastAsked = [...ai.turns].reverse().find(turn => turn.role === 'user');
  const asked = lastAsked && 'text' in lastAsked ? lastAsked.text : null;
  const help = ai.helpAnswer === 'topics' ? null : ai.helpAnswer;
  const helpTopic = help ? COMMAND_HELP_TOPICS[help.topic] : null;
  const problem = swapBlocked
    ? t('commandAiSwapUnavailable')
    : speech.error === 'denied'
      ? t('helperMicDenied')
      : speech.error === 'failed' || heardNothing
        ? t('helperMicFailed')
        : errorState
          ? t(COMPACT_ERRORS[errorState.messageKey] ?? errorState.messageKey, errorState.messageParams)
          : null;

  const pair = isSwapEnabled() ? getDefaultSwapPair() : null;
  const suggestions = [
    ...(pair ? [t('helperSuggestSwap', { amount: '10', from: pair.offer.symbol, to: pair.request.symbol })] : []),
    t('helperSuggestWeek'),
    t('helperSuggestSent')
  ];

  let heading = t('helperHeading');
  let above: string | null = null;
  let body: React.ReactNode = null;
  let stage = 'start';

  if (speech.listening) {
    stage = 'listening';
    heading = speech.transcript || t('helperListening');
  } else if (busy) {
    stage = 'busy';
    heading = asked ?? t('commandAiWorking');
    body = <WaveDots label={t('commandAiWorking')} className="py-3 text-accent-primary" />;
  } else if (problem) {
    stage = 'problem';
    heading = problem;
    const fallback = errorState?.fallbackAction;
    body = fallback && (
      <HelperRows>
        <ListRow
          chevron
          title={t('commandAiOpenNativeForm')}
          onClick={() => onOpenPage(() => navigate(COMMAND_DESTINATIONS[fallback]))}
        />
      </HelperRows>
    );
  } else if (help && helpTopic) {
    stage = `help-${help.topic}`;
    heading = t(`commandAiHelp${help.topic}Title`);
    body = (
      <>
        <p className="text-body-lg leading-relaxed text-ink">{help.answer}</p>
        {'next' in helpTopic && (
          <HelperRows>
            <ListRow
              chevron
              title={wrap(t(`commandAiHelp${helpTopic.next}Title`))}
              onClick={() => {
                const next = t(`commandAiHelp${helpTopic.next}Title`);
                carryRow(next);
                void ai.submitPrompt(next, helpTopic.next);
              }}
            />
          </HelperRows>
        )}
      </>
    );
  } else if (state.kind === 'clarifying') {
    stage = `asks-${state.slot}`;
    above = asked;
    heading = t(state.questionKey, state.questionParams);
    // The request came from this account, so it is not a place to send to.
    const chips = state.chips.filter(chip => chip.patch.recipient !== scope.accountId);
    body = (
      <>
        {state.slot === 'recipient' && <p className="-mt-2 text-body-lg text-muted">{t('helperRecipientHint')}</p>}
        {chips.length === 0 ? (
          <HelperRows>
            <ListRow
              chevron
              title={t('commandAiOpenNativeForm')}
              onClick={() => onOpenPage(() => navigate(COMMAND_DESTINATIONS.send))}
            />
          </HelperRows>
        ) : (
          <HelperRows>
            {chips.map(chip =>
              chip.route ? (
                <CommandAiChip
                  key={chip.id}
                  chip={chip}
                  labelClassName="font-bold text-ink"
                  onClick={() => ai.handleChipClick(chip)}
                  className="flex min-h-14 items-center border-t border-hairline py-3 first:border-t-0"
                />
              ) : (
                <ListRow
                  chevron
                  key={chip.id}
                  data-testid={`helper-chip-${chip.id}`}
                  title={chip.label}
                  subtitle={chip.subtitle}
                  onClick={() => ai.handleChipClick(chip)}
                />
              )
            )}
          </HelperRows>
        )}
      </>
    );
  } else if (state.kind === 'query_result') {
    stage = 'answer';
    above = asked;
    heading = state.result.empty ? t('commandAiQueryEmpty') : state.result.summaryText;
    body = state.result.rows.length > 0 && (
      <HelperRows>
        {state.result.rows.map(row => (
          <ListRow
            key={row.id}
            title={<span className="inline-block first-letter:uppercase">{row.primaryText}</span>}
            value={row.secondaryText}
          />
        ))}
      </HelperRows>
    );
  } else if (state.kind === 'performance_result') {
    stage = 'performance';
    above = asked;
    heading = performanceTitle(state.result, t);
    body = <PerformanceAnswer result={state.result} />;
  } else if (plan) {
    stage = 'plan';
    heading = t('helperStepsHeading');
    body = (
      <HelperRows>
        {plan.steps.map((step, index) => {
          const labels = stepDisplayLabels(step, t);
          return (
            <ListRow
              chevron
              key={index}
              className={cn(plan.opened.includes(index) && 'opacity-50')}
              data-testid={`helper-step-${index}`}
              title={wrap(`${index + 1}. ${labels.summary}`)}
              subtitle={labels.detail || undefined}
              onClick={() => void openStep(index)}
            />
          );
        })}
      </HelperRows>
    );
  } else {
    body = (
      <>
        <p className="-mt-2 text-body-lg text-muted">{t('helperHint')}</p>
        <HelperRows>
          {suggestions.map((suggestion, index) => (
            <ListRow
              chevron
              key={suggestion}
              data-testid={`helper-suggestion-${index}`}
              title={wrap(suggestion)}
              onClick={() => {
                carryRow(suggestion);
                ask(suggestion);
              }}
            />
          ))}
        </HelperRows>
      </>
    );
  }

  const typed = ai.input.trim().length > 0;
  const carriesHeading = stage === 'busy' ? asked !== null : stage === 'listening' && speech.transcript !== '';
  const headingLine = (
    <p
      data-testid="helper-heading"
      data-carry={carriesHeading}
      className={cn(
        'text-title-tab text-balance break-words text-ink',
        speech.listening && !speech.transcript && 'text-muted'
      )}
    >
      {heading}
    </p>
  );
  return (
    <GrowingCard
      data-testid="financial-helper"
      button={button}
      buttonIcon={
        <BreadMark
          className="rounded-full bg-bread-face"
          style={{ width: button.offsetWidth, height: button.offsetWidth }}
        />
      }
      glyph={<Icon name={IconName.Mic} size="md" />}
      leaveTo={leaveTo}
      onClose={onClose}
      onShown={onShown}
      stage={stage}
      carryFrom={carryFrom}
      header={
        <div className="flex items-center gap-2.5">
          <BreadMark className="size-10 rounded-full bg-bread-face" />
          <Dialog.Title className="min-w-0 flex-1 truncate text-row-title text-ink">{t('helperName')}</Dialog.Title>
          <IconButton
            appearance="circle"
            circleSize="36"
            icon={IconName.Close}
            label={t('close')}
            onClick={onClose}
            data-testid="helper-close"
          />
        </div>
      }
      footer={
        <form
          onSubmit={event => {
            event.preventDefault();
            if (!typed || busy) return;
            if (inputRef.current) carryFrom.current = carrySource(inputRef.current);
            ask(ai.input);
          }}
          className={cn(
            'flex h-13 items-center gap-2 rounded-full pr-1 pl-5',
            outlineSurfaceClassName,
            'focus-within:border-accent-primary focus-within:ring-[0.5px] focus-within:ring-inset focus-within:ring-accent-primary'
          )}
        >
          <input
            ref={inputRef}
            data-testid="helper-input"
            type="text"
            enterKeyHint="send"
            autoComplete="off"
            aria-label={t('helperPlaceholder')}
            placeholder={speech.listening ? t('helperListening') : t('helperPlaceholder')}
            readOnly={speech.listening}
            value={ai.input}
            onChange={event => ai.setInput(event.target.value)}
            className="h-full min-w-0 flex-1 bg-transparent text-body-lg text-ink outline-none placeholder:text-muted"
          />
          {typed || !speech.supported ? (
            <button
              type="submit"
              data-testid="helper-send"
              aria-label={t('commandAiSendButton')}
              disabled={!typed || busy}
              className="grid size-11 shrink-0 place-items-center rounded-full bg-accent-primary text-pure-white disabled:bg-fill disabled:text-muted"
            >
              <Icon name={IconName.ArrowUp} size="md" fill="currentColor" />
            </button>
          ) : (
            <button
              type="button"
              data-testid="helper-mic"
              aria-label={t(speech.listening ? 'helperStopListening' : 'helperSpeak')}
              aria-pressed={speech.listening}
              disabled={busy}
              onClick={() => {
                hapticLight();
                setHeardNothing(false);
                if (speech.listening) speech.stop();
                else void speech.start();
              }}
              className={cn(
                'grid size-11 shrink-0 place-items-center rounded-full disabled:opacity-50',
                speech.listening ? 'bg-accent-primary text-pure-white' : 'text-accent-primary'
              )}
            >
              {speech.listening ? (
                <span className="size-3.5 rounded-xs bg-current" />
              ) : (
                <span data-glyph className="flex">
                  <Icon name={IconName.Mic} size="md" />
                </span>
              )}
            </button>
          )}
        </form>
      }
    >
      <AnimatePresence initial={false} mode="popLayout">
        <CardStage
          key={stage}
          stage={stage}
          exit={{ opacity: 0, transition: { ...fade.transition, duration: durations.exit } }}
        >
          <div className="flex flex-col gap-1.5">
            {above && (
              <p data-carry className="text-body-lg text-muted">
                {above}
              </p>
            )}
            {/* The answer waits for the question to leave its place. */}
            {carriesHeading ? headingLine : <Arrive delay={above ? durations.exit : 0}>{headingLine}</Arrive>}
          </div>
          {body && (
            <Arrive
              delay={stage === 'busy' || above ? durations.fast : durations.stagger}
              className="flex flex-col gap-4"
            >
              {body}
            </Arrive>
          )}
        </CardStage>
      </AnimatePresence>
    </GrowingCard>
  );
};

export interface FinancialHelperProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The Bread button, which the card grows out of. */
  button: HTMLElement;
  /** True while the card stands in for that button. */
  onShown: (shown: boolean) => void;
}

/**
 * "Bread helps": a card over the glass screen that takes a request in plain words, typed or spoken, and answers it or
 * opens the right screen filled in. It never sends money: every request ends on the screen the user approves.
 */
const FinancialHelper: FC<FinancialHelperProps> = ({ open, onOpenChange, button, onShown }) => {
  const { publicKey } = useAccount();
  const network = getEffectiveNetworkName();
  const rpcUrl = getEffectiveRpcUrl();
  const scope = useMemo(() => ({ accountId: publicKey, network, rpcUrl }), [publicKey, network, rpcUrl]);
  const scopeKey = useMemo(() => JSON.stringify([publicKey, network, rpcUrl]), [publicKey, network, rpcUrl]);
  const [held, setHeld] = useState<{ scopeKey: string; plan: HelperPlan | null }>({
    scopeKey,
    plan: null
  });
  const plan = held.scopeKey === scopeKey ? held.plan : null;
  const setPlan = useCallback((next: HelperPlan | null) => setHeld({ scopeKey, plan: next }), [scopeKey]);
  const leaveTo = useRef<'button' | 'page'>('button');
  const close = useCallback(() => {
    leaveTo.current = 'button';
    onOpenChange(false);
  }, [onOpenChange]);
  const openPage = useCallback(
    (navigateToPage: () => void) => {
      leaveTo.current = 'page';
      onOpenChange(false);
      navigateToPage();
    },
    [onOpenChange]
  );

  useCloseOnBack(open, close);
  useOverlayScreenKey(open, 'financial-helper');

  return (
    <Dialog.Root open={open} onOpenChange={next => (next ? onOpenChange(true) : close())}>
      <AnimatePresence>
        {open && (
          <HelperCard
            key="helper"
            open={open}
            scope={scope}
            scopeKey={scopeKey}
            plan={plan}
            setPlan={setPlan}
            onClose={close}
            onOpenPage={openPage}
            leaveTo={leaveTo}
            button={button}
            onShown={onShown}
          />
        )}
      </AnimatePresence>
    </Dialog.Root>
  );
};

export default FinancialHelper;
