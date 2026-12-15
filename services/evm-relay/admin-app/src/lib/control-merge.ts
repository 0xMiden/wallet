// The rule that keeps the answer of a control write (pause, targets) on screen over an older overview. The overview
// store needs it, so it lives here; the other rules of the controls are in control-model.ts.
// `mergeGasMode` applies the same rule to the answer of a gas mode write.
import type { ChainControl, ControlChange, GasModeChange, GasModeView } from './api';

/** How long an isolate of the Worker keeps the control of a chain before it reads it again. CONTROL_CACHE_MS. */
export const CONTROL_CACHE_MS = 10_000;
/**
 * After a write, the page keeps the answer of the write over an overview that shows an older change for this long:
 * the overview can come from an isolate that did not read the change yet.
 */
export const CONTROL_HOLD_MS = CONTROL_CACHE_MS + 5_000;

/** The answer of the latest control write of the page for one chain, and when the page got it (milliseconds). */
export interface WrittenControl {
  control: ChainControl;
  receivedAt: number;
}

/** True when change `a` is later than change `b`. */
function later(a: ControlChange | null, b: ControlChange | null): boolean {
  return a !== null && (b === null || a.at > b.at);
}

/**
 * The control to show for a chain: the control of the overview, but for a short time after a write, the answer of
 * that write wherever the overview shows no later change. Each part (the switch, the targets) is compared alone.
 */
export function mergeControl(
  read: ChainControl | null,
  written: WrittenControl | null,
  now: number
): ChainControl | null {
  if (written === null || now - written.receivedAt > CONTROL_HOLD_MS) return read;
  if (read === null) return written.control;
  const own = written.control;
  const pausePart = later(read.pausedChange, own.pausedChange) ? read : own;
  const targets = later(read.targets.change, own.targets.change) ? read.targets : own.targets;
  return { paused: pausePart.paused, pausedChange: pausePart.pausedChange, targets };
}

/** The answer of the latest gas mode write of the page, and when the page got it (milliseconds). */
export interface WrittenGasMode {
  view: GasModeView;
  receivedAt: number;
}

function laterGasChange(a: GasModeChange | null, b: GasModeChange | null): boolean {
  return a !== null && (b === null || a.at > b.at);
}

/**
 * The gas mode to show: the gas mode of the overview, but for CONTROL_HOLD_MS after a write, the answer of that write
 * when the overview shows no later change. Null `read`: the overview has no gas mode (an older Worker), so the read
 * applies.
 */
export function mergeGasMode(
  read: GasModeView | null,
  written: WrittenGasMode | null,
  now: number
): GasModeView | null {
  if (read === null || written === null || now - written.receivedAt > CONTROL_HOLD_MS) return read;
  return laterGasChange(read.change, written.view.change) ? read : written.view;
}
