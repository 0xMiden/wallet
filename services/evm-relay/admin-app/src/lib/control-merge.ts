// The rule that keeps the answer of a control write (pause, targets) on screen over an older overview. The overview
// store needs it, so it lives here; the other rules of the controls are in control-model.ts.
// `mergeGasMode`, `mergeRpc` and `mergeAlerts` apply the same rule to the answers of the gas mode, RPC endpoint and
// alerts writes.
import type { AlertsView, ChainControl, ControlChange, GasModeChange, GasModeView, RpcView } from './api';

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

/** The answer of the latest RPC endpoint write of the page for one chain. `rpc: null`: the chain was removed. */
export interface WrittenRpc {
  rpc: RpcView | null;
  receivedAt: number;
}

/** What an overview chain shows after an RPC endpoint write: `keep: false` hides the chain that the write removed. */
export interface RpcMerge {
  keep: boolean;
  rpc: RpcView | null;
}

/**
 * The RPC endpoint to show for a chain of an overview read: the read, but for CONTROL_HOLD_MS after a write, the answer
 * of that write when the read shows no later change. A write that removed the chain hides the chain for that time,
 * unless the read shows a change after the write. Null `read`: the Worker sends no `rpc` field, so the read applies.
 */
export function mergeRpc(read: RpcView | null, written: WrittenRpc | null, now: number): RpcMerge {
  if (read === null || written === null || now - written.receivedAt > CONTROL_HOLD_MS) return { keep: true, rpc: read };
  if (written.rpc === null) {
    const changedAfter = read.change !== null && read.change.at > written.receivedAt;
    return changedAfter ? { keep: true, rpc: read } : { keep: false, rpc: null };
  }
  return { keep: true, rpc: laterGasChange(read.change, written.rpc.change) ? read : written.rpc };
}

/** The answer of the latest alerts write of the page. */
export interface WrittenAlerts {
  view: AlertsView;
  receivedAt: number;
}

/**
 * The alerts to show: the read, but for CONTROL_HOLD_MS after a write, the answer of that write. The view has no
 * change time, so the answer wins for that time. Null `read`: the Worker sends no `alerts` field.
 */
export function mergeAlerts(read: AlertsView | null, written: WrittenAlerts | null, now: number): AlertsView | null {
  if (read === null || written === null || now - written.receivedAt > CONTROL_HOLD_MS) return read;
  return written.view;
}
