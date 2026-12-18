// The confirm dialog of the pause switch of a chain. Pause takes the chain away from the wallet, so the dialog says in
// plain words what happens, and its first focus is on Cancel: one stray click or Enter cannot pause a chain. Resume
// gives the chain back, so its first focus is on Resume. The rules and the sentences are in pause-model.ts.
// A write that succeeds calls applyControl of the overview store. The frame is the shared ConfirmDialog.
import { useRef, useState } from 'react';

import { ConfirmDialog } from '@/components/confirm-dialog';
import { DialogMessage } from '@/components/dialog-message';
import { postPause } from '@/lib/api';
import { outcomeUnknown, writeWithTimeout } from '@/lib/control-model';
import { useDialogSlot } from '@/lib/dialogs';
import type { DialogRequestOf } from '@/lib/dialogs';
import { SIGN_IN_PATH, isSessionError } from '@/lib/errors';
import { useChain, useNow, useOverviewActions } from '@/lib/overview-store';
import { writeDone } from '@/lib/write-toast';

import { pauseDoneText, pauseView } from './pause-model';
import type { PausePhase } from './pause-model';

interface PauseState {
  /** The open request that this state belongs to. A new request starts a new state. */
  request: DialogRequestOf<'pause'>;
  /** True: pause. False: resume. Fixed when the dialog opens. */
  pause: boolean;
  phase: PausePhase;
  failure: unknown;
}

export function PauseDialog() {
  const [state, setState] = useState<PauseState | null>(null);
  // The phase for canClose, which runs outside a render: it must see a change at once.
  const phaseRef = useRef<PausePhase>('confirm');
  const slot = useDialogSlot('pause', { canClose: () => phaseRef.current !== 'sending' });
  const chain = useChain(slot.shown?.chainId ?? null);
  const control = chain?.control ?? null;
  const { applyControl, endSession, refresh } = useOverviewActions();
  const now = useNow(15_000);

  // A new open: fix the direction (pause a running chain, resume a paused chain) and start again.
  if (slot.request !== null && state?.request !== slot.request) {
    phaseRef.current = 'confirm';
    setState({ request: slot.request, pause: control === null || !control.paused, phase: 'confirm', failure: null });
  }

  const setPhase = (request: DialogRequestOf<'pause'>, phase: PausePhase, failure: unknown = null) => {
    phaseRef.current = phase;
    setState(current => (current === null || current.request !== request ? current : { ...current, phase, failure }));
  };

  const pause = state?.pause ?? true;
  const phase = state?.phase ?? 'confirm';
  const view = pauseView({ pause, phase, failure: state?.failure ?? null, control, name: chain?.name ?? null, now });
  const destructive = pause && (view.action === 'send' || view.busy);

  const send = async (current: PauseState) => {
    if (chain === null || control === null) return;
    const request = { chainId: current.request.chainId, paused: current.pause };
    const name = chain.name;
    setPhase(current.request, 'sending');
    try {
      const answer = await writeWithTimeout(signal => postPause(request, signal));
      if (answer.chainId !== request.chainId) throw new Error('The answer names another chain.');
      applyControl(answer.chainId, answer.control);
      writeDone(pauseDoneText(answer.control.paused, name), answer.logged);
      setPhase(current.request, 'confirm');
      slot.close();
    } catch (error) {
      const session = isSessionError(error);
      setPhase(current.request, session ? 'session' : 'failed', error);
      if (session) endSession();
      if (outcomeUnknown(error)) refresh().catch(() => {});
    }
  };

  const onConfirm = () => {
    if (state === null) return;
    switch (view.action) {
      case 'send':
        send(state).catch(() => {});
        return;
      case 'close':
        slot.close();
        return;
      case 'sign-in':
        window.location.assign(SIGN_IN_PATH);
        return;
      default:
        return;
    }
  };

  return (
    <ConfirmDialog
      {...slot.rootProps}
      contentProps={slot.contentProps}
      title={view.title}
      description={
        <ul className="text-foreground marker:text-muted-foreground flex list-disc flex-col gap-1.5 pl-5">
          {view.points.map(point => (
            <li key={point}>{point}</li>
          ))}
        </ul>
      }
      confirmLabel={view.confirmLabel}
      tone={destructive ? 'destructive' : 'default'}
      busy={view.busy}
      disabled={view.action === 'none'}
      // Pause: the first focus is on Cancel. Resume gives the chain back: the first focus is on the action.
      initialFocus={pause ? 'cancel' : 'confirm'}
      onConfirm={onConfirm}
    >
      {view.last === '' ? null : <p className="text-muted-foreground text-xs">{view.last}</p>}
      <div aria-live="polite" className="empty:hidden">
        {view.message === null ? null : <DialogMessage tone={view.message.tone} text={view.message.text} />}
      </div>
    </ConfirmDialog>
  );
}
