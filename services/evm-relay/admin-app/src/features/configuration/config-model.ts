// The rows of the chain configuration: one row for each served chain, with its deposits switch, its targets and its
// last change. Pure: the table and the list only render these views. The words are the words of the chain card and of
// the attention list (lib/control-model.ts), so one state reads the same on every tab.
import { rpcCellView, type RpcCellView } from './rpc-model';
import type { Chain, ChainControl } from '../../lib/api';
import {
  CONTROLS_UNREAD_TEXT,
  changeText,
  pauseActionView,
  pausedByText,
  sourceText,
  targetsEditView,
  targetsLine,
  type ControlActionView
} from '../../lib/control-model';

/** The tones of StatusBadge (components/status-badge.tsx). A copy, so that the tests need no `@/` path. */
export type Tone = 'neutral' | 'success' | 'warning' | 'critical' | 'info';

/** The text of a chain on a Worker that sends no controls (a Worker older than the controls). */
export const CONTROLS_ABSENT_TEXT = 'This Worker has no run-time controls';

export type DepositsView =
  | { kind: 'running' | 'paused'; tone: Tone; text: string; detail: string | null }
  | { kind: 'unread' | 'absent'; text: string };

export type TargetsCellView =
  | { kind: 'ok'; line: string; source: string }
  | { kind: 'unread' | 'absent'; text: string };

export interface ConfigRowView {
  chainId: number;
  name: string;
  /** `Chain ID 8453`. */
  idText: string;
  deposits: DepositsView;
  targets: TargetsCellView;
  /** The newest change of the controls of the chain on the dashboard, or a dash text. */
  last: string;
  pause: (ControlActionView & { paused: boolean }) | null;
  edit: ControlActionView | null;
  /** The RPC endpoint of the chain (rpc-model.ts). */
  rpc: RpcCellView;
}

export const NO_CHANGE_TEXT = 'No change here yet';

function deposits(control: ChainControl, now: number): DepositsView {
  if (!control.paused) return { kind: 'running', tone: 'success', text: 'Running', detail: null };
  return { kind: 'paused', tone: 'neutral', text: 'Paused', detail: pausedByText(control, now) };
}

/** The newest change of the pause switch and of the targets, as a short sentence. */
export function lastChangeText(control: ChainControl, now: number): string {
  const pause = control.pausedChange;
  const targets = control.targets.change;
  if (pause !== null && (targets === null || pause.at >= targets.at)) {
    return `${control.paused ? 'Paused' : 'Resumed'} by ${changeText(pause, now)}`;
  }
  if (targets !== null) return `Targets changed by ${changeText(targets, now)}`;
  return NO_CHANGE_TEXT;
}

export function configRow(chain: Chain, now: number): ConfigRowView {
  const base = {
    chainId: chain.chainId,
    name: chain.name,
    idText: `Chain ID ${chain.chainId}`,
    pause: pauseActionView(chain),
    edit: targetsEditView(chain),
    rpc: rpcCellView(chain, now)
  };
  if (chain.controlAbsent) {
    return {
      ...base,
      deposits: { kind: 'absent', text: CONTROLS_ABSENT_TEXT },
      targets: { kind: 'absent', text: CONTROLS_ABSENT_TEXT },
      last: NO_CHANGE_TEXT
    };
  }
  const control = chain.control;
  if (control === null) {
    return {
      ...base,
      deposits: { kind: 'unread', text: CONTROLS_UNREAD_TEXT },
      targets: { kind: 'unread', text: CONTROLS_UNREAD_TEXT },
      last: NO_CHANGE_TEXT
    };
  }
  const line = targetsLine(control.targets);
  return {
    ...base,
    deposits: deposits(control, now),
    targets: { kind: 'ok', line: line.text, source: sourceText(control.targets, now) },
    last: lastChangeText(control, now)
  };
}

/** The rows of the configuration, in the order of the overview (chain id order). */
export function configRows(chains: Chain[], now: number): ConfigRowView[] {
  return chains.map(chain => configRow(chain, now));
}

/** The count line of the card: `7 chains, 1 paused`. */
export function configSummary(rows: ConfigRowView[]): string {
  const paused = rows.filter(row => row.deposits.kind === 'paused').length;
  const chains = `${rows.length} ${rows.length === 1 ? 'chain' : 'chains'}`;
  return paused === 0 ? chains : `${chains}, ${paused} paused`;
}
