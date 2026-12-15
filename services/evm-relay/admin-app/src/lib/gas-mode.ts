// The words of the gas mode. The header, the gas mode card and the gas mode dialog use them, so the same mode has the
// same name and the same sentence everywhere. Pure.
import type { GasMode, GasModeView } from './api';

/** The gas mode in words. An unknown mode (an older or newer Worker) shows as the Worker sends it. */
export function modeText(mode: string): string {
  switch (mode) {
    case 'deduct':
      return 'Deduct';
    case 'sponsor':
      return 'Sponsor';
    default:
      return mode;
  }
}

/** What a gas mode does, in one sentence. */
export function modeSentence(mode: GasMode): string {
  switch (mode) {
    case 'sponsor':
      return 'The relayer pays the gas of each relay.';
    case 'deduct':
      return 'Each batch pays a fee to the relayer for its gas.';
  }
}

/**
 * The problem of the gas mode in effect, or null. A dashboard value of `deduct` while the deploy config does not have
 * the values that `deduct` needs: the Worker refuses every public request (503) until an operator sets Sponsor or a
 * deploy adds the values.
 */
export function gasModeOutage(view: GasModeView | null): string | null {
  if (view === null || view.effective !== 'deduct' || view.deductProblem === null) return null;
  return (
    'The Worker refuses every quote and relay: Deduct is set here, but the deploy config cannot serve it. ' +
    `${view.deductProblem} Use Sponsor in Configuration, or deploy the missing values.`
  );
}
