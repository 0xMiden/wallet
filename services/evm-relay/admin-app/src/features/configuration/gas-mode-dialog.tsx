// The confirm dialog of a gas mode change. A change applies to every chain at once, so the dialog says what the new
// mode does and what happens to the quotes, and its first focus is on Cancel. The rules and the sentences are in
// gas-mode-model.ts. A write that succeeds calls applyGasMode of the overview store, so the card and the header show
// the new mode at once. The write, the time limit, the session rule and the read after an unknown outcome are the
// same as those of the pause dialog.
import { useRef, useState } from 'react';

import { ConfirmDialog } from '@/components/confirm-dialog';
import { DialogMessage } from '@/components/dialog-message';
import { postGasMode } from '@/lib/api';
import { outcomeUnknown, writeWithTimeout } from '@/lib/control-model';
import { useDialogSlot } from '@/lib/dialogs';
import type { DialogRequestOf } from '@/lib/dialogs';
import { SIGN_IN_PATH, isSessionError } from '@/lib/errors';
import { useOverview, useOverviewActions } from '@/lib/overview-store';
import { writeDone } from '@/lib/write-toast';

import { GAS_MODE_CARD_ID } from './gas-mode-card';
import { gasModeDialogView, gasModeDoneText, type GasModePhase } from './gas-mode-model';

interface GasModeState {
  /** The open request that this state belongs to. A new request starts a new state. */
  request: DialogRequestOf<'gas-mode'>;
  phase: GasModePhase;
  failure: unknown;
}

export function GasModeDialog() {
  const [state, setState] = useState<GasModeState | null>(null);
  // The phase for canClose, which runs outside a render: it must see a change at once.
  const phaseRef = useRef<GasModePhase>('confirm');
  const slot = useDialogSlot('gas-mode', {
    canClose: () => phaseRef.current !== 'sending',
    fallbackFocus: () => document.getElementById(GAS_MODE_CARD_ID)
  });
  const overview = useOverview();
  const gasMode = overview?.gasMode ?? null;
  const { applyGasMode, endSession, refresh } = useOverviewActions();

  if (slot.request !== null && state?.request !== slot.request) {
    phaseRef.current = 'confirm';
    setState({ request: slot.request, phase: 'confirm', failure: null });
  }

  const setPhase = (request: DialogRequestOf<'gas-mode'>, phase: GasModePhase, failure: unknown = null) => {
    phaseRef.current = phase;
    setState(current => (current === null || current.request !== request ? current : { ...current, phase, failure }));
  };

  const target = slot.shown?.mode ?? null;
  const view = gasModeDialogView({
    target,
    phase: state?.phase ?? 'confirm',
    failure: state?.failure ?? null,
    gasMode
  });

  const send = async (current: GasModeState) => {
    setPhase(current.request, 'sending');
    try {
      const answer = await writeWithTimeout(signal => postGasMode({ mode: current.request.mode }, signal));
      applyGasMode(answer.gasMode);
      writeDone(gasModeDoneText(answer.gasMode), answer.logged);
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
      busy={view.busy}
      disabled={view.action === 'none'}
      onConfirm={onConfirm}
    >
      <div aria-live="polite" className="empty:hidden">
        {view.message === null ? null : <DialogMessage tone={view.message.tone} text={view.message.text} />}
      </div>
    </ConfirmDialog>
  );
}
