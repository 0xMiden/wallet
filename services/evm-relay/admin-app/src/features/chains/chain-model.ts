// The view model of a chain card: every value that a card shows, as text, made by pure functions. No DOM access.
import type { Chain, ChainOk, FundsLevel, Limits, Overview, SwapUnavailableReason } from '../../lib/api';
import { bridgeSource, bridgeSourceProblem, isBridgeDestination } from '../../lib/bridge-sources';
import { chargeTotals } from '../../lib/charges';
import type { Valued } from '../../lib/charges';
import {
  CONTROLS_UNREAD_TEXT,
  pauseActionView,
  pausedByText,
  targetsLine,
  type ControlActionView
} from '../../lib/control-model';
import { formatAmount, formatCount, formatUsd, meterPosition, toBigInt, usdCents } from '../../lib/format';
import { pageHash } from '../../lib/page-hash';
import { rebalanceToken } from '../../lib/rebalance-token';

/** The tones of StatusBadge (components/status-badge.tsx). A copy, so that the tests need no `@/` path. */
export type Tone = 'neutral' | 'success' | 'warning' | 'critical' | 'info';

/** The one status of a card. `unchecked`: the Worker could not check the chain. */
export type ChainStatusKey = 'ok' | 'low' | 'critical' | 'paused' | 'unchecked';

export interface ChainStatusView {
  key: ChainStatusKey;
  tone: Tone;
  /** The words of the badge. */
  text: string;
}

/** The words of the gas levels. */
export const LEVEL_TEXT: Record<FundsLevel, string> = { ok: 'OK', low: 'Low', critical: 'Critical' };

/** Why a chain has no rebalance. */
export const REASON_TEXT: Record<SwapUnavailableReason, string> = {
  native_is_stable: 'Gas is paid in USDC here',
  no_uniswap: 'No Uniswap deployment',
  no_stable_token: 'No stablecoin to sell'
};

export const UNAVAILABLE_TITLE = 'Could not check';
export const UNAVAILABLE_TEXT = 'The RPC or the sender of this chain did not answer.';
export { CONTROLS_UNREAD_TEXT, pausedByText };
export const FEE_NOTE =
  'Fee totals in USD use the current price of each native coin, not its price at the time of each relay.';

function isPaused(chain: Chain): boolean {
  return chain.control !== null && chain.control.paused;
}

/**
 * The one status of a card, in the order of the attention list: critical gas first, then paused, then low gas, then
 * not checked. A card has one badge, so a paused chain with low gas shows "Paused", and its relays-left number and
 * meter still show the low level.
 */
export function chainStatus(chain: Chain): ChainStatusView {
  const level: FundsLevel | null = chain.status === 'ok' ? chain.gas.level : null;
  switch (true) {
    case level === 'critical':
      return { key: 'critical', tone: 'critical', text: LEVEL_TEXT.critical };
    case isPaused(chain):
      return { key: 'paused', tone: 'neutral', text: 'Paused' };
    case level === 'low':
      return { key: 'low', tone: 'warning', text: LEVEL_TEXT.low };
    case level === null:
      return { key: 'unchecked', tone: 'neutral', text: 'Not checked' };
    default:
      return { key: 'ok', tone: 'success', text: LEVEL_TEXT.ok };
  }
}

export interface RunwayView {
  level: FundsLevel;
  /** False when the cost per relay is unknown: the number reads `Unknown` and the meter is empty. */
  known: boolean;
  /** `1,204` or `Unknown`. */
  text: string;
  /** The fill of the meter, 0 to 1 (meterPosition of format.ts). */
  position: number;
  /** The marks of the critical and the low thresholds on the meter, 0 to 1. */
  criticalMark: number;
  lowMark: number;
  /** The text alternative of the meter. */
  label: string;
}

/** The relays-left number and the gas meter. */
export function runway(chain: ChainOk, limits: Pick<Limits, 'lowRelaysLeft' | 'criticalRelaysLeft'>): RunwayView {
  const { level, relaysLeft } = chain.gas;
  const low = limits.lowRelaysLeft;
  const critical = limits.criticalRelaysLeft;
  const thresholds = `Low under ${formatCount(low)}, critical under ${formatCount(critical)}.`;
  const marks = { criticalMark: meterPosition(critical, low), lowMark: meterPosition(low, low) };
  if (relaysLeft === null) {
    return { level, known: false, text: 'Unknown', position: 0, ...marks, label: `Relays left unknown. ${thresholds}` };
  }
  const text = formatCount(relaysLeft);
  return {
    level,
    known: true,
    text,
    position: meterPosition(relaysLeft, low),
    ...marks,
    label: `${text} relay${relaysLeft === 1 ? '' : 's'} left. ${thresholds}`
  };
}

/** An amount for display with its unit, and its USD value (`≈ $1,086.76`, empty when no price). */
export interface AmountView {
  value: string;
  unit: string;
  usd: string;
}

/** The gas balance of the relayer. */
export function gasBalance(chain: ChainOk): AmountView {
  const { native } = chain;
  const balance = toBigInt(native.balance) ?? 0n;
  return {
    value: formatAmount(balance, native.decimals, { significant: 5, maxFraction: 6 }),
    unit: native.symbol,
    usd: formatUsd(usdCents(balance, native.decimals, native.priceUsd), { approximate: true })
  };
}

/** The gas that the relays of the chain used, in total. */
export function gasSpent(chain: ChainOk): AmountView {
  const { native } = chain;
  const spent = toBigInt(chain.stats.gasSpentWei) ?? 0n;
  return {
    value: formatAmount(spent, native.decimals, { significant: 4, maxFraction: 6 }),
    unit: native.symbol,
    usd: formatUsd(usdCents(spent, native.decimals, native.priceUsd), { approximate: true })
  };
}

export interface CostView {
  /** Null when the cost is unknown: the stat reads `Unknown`. */
  value: string | null;
  unit: string;
  /** Where the cost comes from. Empty when the cost is unknown. */
  source: string;
}

/** The cost of one relay. */
export function costPerRelay(chain: ChainOk): CostView {
  const { native, gas } = chain;
  const wei = toBigInt(gas.costPerRelayWei);
  if (wei === null) return { value: null, unit: native.symbol, source: '' };
  return {
    value: formatAmount(wei, native.decimals, { significant: 3, maxFraction: 8 }),
    unit: native.symbol,
    source: gas.costSource === 'history' ? 'Mean of recent relays' : 'Estimate at current fee'
  };
}

export interface TokenRowView {
  /** The lower-case address. */
  key: string;
  value: string;
  symbol: string;
  /** `Under 5 USD` for a stablecoin that a rebalance cannot sell now, else null. */
  note: string | null;
}

export interface StablecoinsView {
  rows: TokenRowView[];
  /** Why the chain has no rebalance (REASON_TEXT), or null. */
  reason: string | null;
}

/** The fee tokens of the relayer, and why a swap is not possible. */
export function stablecoins(chain: ChainOk, limits: Pick<Limits, 'minSwapUsd'>): StablecoinsView {
  const rows = chain.tokens.map(token => {
    const balance = toBigInt(token.balance) ?? 0n;
    const tooSmall = chain.swap.available && token.stable && !token.swappable;
    return {
      key: token.token.toLowerCase(),
      value: formatAmount(balance, token.decimals, {
        significant: 6,
        maxFraction: 2,
        minFraction: token.stable ? 2 : 0
      }),
      symbol: token.symbol,
      note: tooSmall ? `Under ${limits.minSwapUsd} USD` : null
    };
  });
  const reason = chain.swap.available || chain.swap.reason === null ? null : REASON_TEXT[chain.swap.reason];
  return { rows, reason };
}

export interface RelayCountsView {
  succeeded: string;
  /** `21 reverted, 6 expired`. */
  outcomes: string;
  last24h: string;
  pending: string;
  hasPending: boolean;
}

export function relayCounts(chain: ChainOk): RelayCountsView {
  const { stats } = chain;
  return {
    succeeded: formatCount(stats.relays.succeeded),
    outcomes: `${formatCount(stats.relays.reverted)} reverted, ${formatCount(stats.relays.expired)} expired`,
    last24h: formatCount(stats.relaysLast24h),
    pending: formatCount(stats.pending),
    hasPending: stats.pending > 0
  };
}

export interface ChargesView {
  /** `Fees of 8,439 charged relays`. */
  title: string;
  estimated: { value: string; unit: string };
  /** One amount for each fee token. Empty: the card shows `None`. */
  taken: Valued[];
  used: { value: string; unit: string };
  /** `+$12.40`, `−$3.10`, or `No price`. */
  net: string;
  /** The tone of the net: `critical` when the relayer lost money, else `neutral`. */
  netTone: Tone;
}

/** The fee totals of the chain in `deduct` mode. Null when no relay had a charge (the block is hidden). */
export function charges(chain: ChainOk): ChargesView | null {
  const totals = chargeTotals(chain.stats.charges, chain.native, chain.tokens);
  if (totals === null) return null;
  const { native } = chain;
  const nativeText = (wei: bigint) => formatAmount(wei, native.decimals, { significant: 4, maxFraction: 8 });
  return {
    title: `Fees of ${formatCount(totals.relays)} charged relays`,
    estimated: { value: nativeText(totals.estimatedCostWei), unit: native.symbol },
    taken: totals.taken,
    used: { value: nativeText(totals.usedCostWei), unit: native.symbol },
    net: totals.net === null ? 'No price' : formatUsd(totals.net, { signed: true }),
    netTone: totals.net !== null && totals.net < 0n ? 'critical' : 'neutral'
  };
}

/** True when a chain shows fee totals: the page then shows FEE_NOTE under the chains. */
export function showsFeeNote(overview: Pick<Overview, 'chains'>): boolean {
  return overview.chains.some(chain => chain.status === 'ok' && (chain.stats.charges?.relays ?? 0) > 0);
}

/**
 * The controls of a card. `absent`: a Worker older than the controls; the card hides the line and the Targets and
 * Pause actions. `unread`: the Worker could not read the controls. `ok`: the targets line and the pause state.
 */
export type ControlsView =
  | { kind: 'absent' }
  | { kind: 'unread'; text: string }
  | {
      kind: 'ok';
      /** `3 of 5 contracts allowed`. */
      targets: string;
      /** True when an operator set the list on the dashboard: the card adds `set here`. */
      setHere: boolean;
      paused: boolean;
      /** `Paused by ops@miden.team, 4 min ago`, `Paused`, or null when the chain runs. */
      pausedBy: string | null;
    };

export function controls(chain: Chain, now: number): ControlsView {
  if (chain.controlAbsent) return { kind: 'absent' };
  const control = chain.control;
  if (control === null) return { kind: 'unread', text: CONTROLS_UNREAD_TEXT };
  const line = targetsLine(control.targets);
  return {
    kind: 'ok',
    targets: line.text,
    setHere: line.setHere,
    paused: control.paused,
    pausedBy: control.paused ? pausedByText(control, now) : null
  };
}

export type ActionView = ControlActionView;

export interface RebalanceActionView extends ActionView {
  /** The token to sell first, or null. */
  token: string | null;
  /** True when the gas is low or critical and a rebalance can start: the card makes it the primary action. */
  suggested: boolean;
  /** True while a rebalance of this chain runs: the button shows that flow. */
  running: boolean;
}

/**
 * The Rebalance action of a card. A card has one button: it opens the sheet with the largest swappable stablecoin,
 * and when no token can start a rebalance, the button says why.
 * @param flow the rebalance that runs on this chain now, or null. While a rebalance runs, the button reads
 *   "In progress" and opens the sheet of that flow.
 */
export function rebalanceAction(
  chain: Chain,
  limits: Pick<Limits, 'minSwapUsd'>,
  flow: { token: string | null } | null = null
): RebalanceActionView {
  if (flow !== null) {
    const key = flow.token?.toLowerCase() ?? null;
    const sold = chain.status === 'ok' ? chain.tokens.find(token => token.token.toLowerCase() === key) : undefined;
    return {
      enabled: true,
      reason: null,
      text: 'In progress',
      label: `Show the rebalance of ${sold?.symbol ?? 'the stablecoin'} on ${chain.name}`,
      token: flow.token,
      suggested: false,
      running: true
    };
  }
  const off = (reason: string): RebalanceActionView => ({
    enabled: false,
    reason,
    text: 'Rebalance',
    label: `Rebalance on ${chain.name}`,
    token: null,
    suggested: false,
    running: false
  });
  if (chain.status !== 'ok') return off(`${UNAVAILABLE_TITLE}. ${UNAVAILABLE_TEXT}`);
  if (!chain.swap.available) return off(chain.swap.reason === null ? 'No rebalance' : REASON_TEXT[chain.swap.reason]);
  const token = rebalanceToken(chain);
  if (token === null) {
    const hasStable = chain.tokens.some(item => item.stable);
    return off(hasStable ? `Each stablecoin is under ${limits.minSwapUsd} USD` : REASON_TEXT.no_stable_token);
  }
  return {
    enabled: true,
    reason: null,
    text: 'Rebalance',
    label: `Rebalance ${token.symbol} on ${chain.name}`,
    token: token.token,
    suggested: chain.gas.level !== 'ok',
    running: false
  };
}

export interface BridgeActionView extends ActionView {
  /** True while a gas bridge to this chain runs: the button shows that flow. */
  running: boolean;
}

/**
 * The Bridge gas action of a card: send ETH of the relayer on Ethereum through NEAR Intents to the gas of this chain.
 * Null for a chain that cannot receive a bridge (Ethereum itself, a chain that the Worker could not read, or a chain
 * whose coin NEAR Intents does not take): the card shows no button.
 * @param chains every chain of the overview: the source is the Ethereum chain among them.
 * @param flow the destination of the gas bridge that runs now, or null.
 */
export function bridgeAction(
  chain: Chain,
  chains: readonly Chain[],
  flow: { toChainId: number } | null = null
): BridgeActionView | null {
  if (!isBridgeDestination(chain)) return null;
  const label = `Bridge gas from Ethereum to ${chain.name}`;
  if (flow !== null && flow.toChainId === chain.chainId) {
    return {
      enabled: true,
      reason: null,
      text: 'In progress',
      label: `Show the gas bridge to ${chain.name}`,
      running: true
    };
  }
  const off = (reason: string): BridgeActionView => ({
    enabled: false,
    reason,
    text: 'Bridge gas',
    label,
    running: false
  });
  if (flow !== null) return off('A gas bridge to another chain runs now. Wait for it to end.');
  const problem = bridgeSourceProblem(bridgeSource(chains));
  if (problem !== null) return off(problem);
  return { enabled: true, reason: null, text: 'Bridge gas', label, running: false };
}

/** The Pause or Resume action (pauseActionView of lib/control-model.ts, which the configuration also uses). */
export const pauseAction = pauseActionView;

/**
 * The link from a card to the row of the chain on the Configuration tab, where the operator edits the targets. The
 * card keeps the targets line, so the link only says where to change it.
 */
export function configureLink(chain: Pick<Chain, 'chainId' | 'name'>): { href: string; text: string; label: string } {
  return {
    href: pageHash('configuration', chain.chainId),
    text: 'Configure',
    label: `Configure ${chain.name}: targets and deposits`
  };
}
