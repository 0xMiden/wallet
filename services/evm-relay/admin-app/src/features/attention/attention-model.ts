// The lines of the "Needs attention" area: one line for each chain that needs an operator. Pure functions: no DOM
// access.
import type { Chain, FundsLevel, Overview } from '../../lib/api';
import { pausedText } from '../../lib/control-model';
import { formatCount } from '../../lib/format';
import { rebalanceToken } from '../../lib/rebalance-token';

/** `critical` and `low`: the gas level. `paused`: an operator paused the chain. `unknown`: the Worker could not check it. */
export type AttentionLevel = 'critical' | 'paused' | 'low' | 'unknown';

/** The one shortcut of a line. `resume` opens the pause dialog; `rebalance` opens the rebalance sheet with a token. */
export type AttentionAction =
  | { kind: 'resume'; label: string }
  | { kind: 'rebalance'; token: string; symbol: string; label: string };

export interface AttentionItem {
  /** Stable for one problem of one chain, so a row keeps its place while its text changes. */
  key: string;
  level: AttentionLevel;
  chainId: number;
  chainName: string;
  /** The text after the chain name: `not enough gas for one relay`. */
  text: string;
  action: AttentionAction | null;
}

interface Ranked extends AttentionItem {
  rank: number;
  left: number;
}

/** The one line of a page with no attention item. `served`: the Worker serves at least one chain. */
export interface QuietLine {
  text: string;
  served: boolean;
}

/**
 * The line in place of the list when no chain needs an operator.
 * @param stale the last read failed, so the line is about the data on screen, not about now
 */
export function quietLine(chainCount: number, stale: boolean): QuietLine {
  switch (true) {
    // The summary and the chain list say that the Worker serves no chain; this line does not say it a third time.
    case chainCount === 0:
      return { text: 'No chain needs attention.', served: false };
    case stale:
      return { text: 'All chains were in order at the last update.', served: true };
    default:
      return { text: 'All chains are in order.', served: true };
  }
}

/**
 * The count of the lines and the level of the first line (the most severe), for the badge on the Overview tab while
 * another tab is open. Null when no line needs an operator.
 */
export function attentionCount(items: AttentionItem[]): { count: number; level: AttentionLevel } | null {
  const [first] = items;
  return first === undefined ? null : { count: items.length, level: first.level };
}

/** The runway of a chain with low or critical gas. */
export function runwayText(relaysLeft: number | null, level: FundsLevel): string {
  if (relaysLeft === null) return level === 'critical' ? 'gas is critical' : 'gas is low';
  if (relaysLeft === 0) return 'not enough gas for one relay';
  return `about ${formatCount(relaysLeft)} relay${relaysLeft === 1 ? '' : 's'} left`;
}

/**
 * The accessible name of a shortcut: the action, then the reason of the line in parentheses. The chain card has an
 * action with the same first words ("Rebalance USDC on Base"), so the reason makes the two names different.
 */
function actionLabel(action: string, text: string): string {
  return `${action} (${text})`;
}

function rebalanceAction(chain: Chain, text: string): AttentionAction | null {
  if (chain.status !== 'ok') return null;
  const best = rebalanceToken(chain);
  if (best === null) return null;
  return {
    kind: 'rebalance',
    token: best.token,
    symbol: best.symbol,
    label: actionLabel(`Rebalance ${best.symbol} on ${chain.name}`, text)
  };
}

/**
 * The lines of an overview: gas critical, paused, gas low, or not checked. Critical first, then paused, then low,
 * then the chains that could not be checked; the shortest runway first in each group. A paused chain with low gas has
 * two lines.
 */
export function attentionItems(overview: Pick<Overview, 'chains'>, now: number): AttentionItem[] {
  const items: Ranked[] = [];
  for (const chain of overview.chains) {
    const base = { chainId: chain.chainId, chainName: chain.name };
    if (chain.control !== null && chain.control.paused) {
      const text = pausedText(chain.control, now);
      items.push({
        ...base,
        key: `p${chain.chainId}`,
        level: 'paused',
        rank: 1,
        left: 0,
        text,
        action: { kind: 'resume', label: actionLabel(`Resume deposits on ${chain.name}`, text) }
      });
    }
    if (chain.status !== 'ok') {
      items.push({
        ...base,
        key: `u${chain.chainId}`,
        level: 'unknown',
        rank: 3,
        left: 0,
        text: 'could not check the balance',
        action: null
      });
      continue;
    }
    const { level, relaysLeft } = chain.gas;
    if (level === 'ok') continue;
    const text = runwayText(relaysLeft, level);
    items.push({
      ...base,
      key: `g${chain.chainId}`,
      level,
      rank: level === 'critical' ? 0 : 2,
      left: relaysLeft ?? 0,
      text,
      action: rebalanceAction(chain, text)
    });
  }
  items.sort((a, b) => a.rank - b.rank || a.left - b.left);
  return items.map(item => ({
    key: item.key,
    level: item.level,
    chainId: item.chainId,
    chainName: item.chainName,
    text: item.text,
    action: item.action
  }));
}
