// The numbers of the summary row, from the overview only. Pure functions: no DOM access.
//
// Rules:
// - A chain that the Worker could not check adds nothing to a total. The row says how many chains the totals leave
//   out, so a missing chain never reads as zero.
// - USD totals use the current price of each native coin (the rule of charges.ts). A chain with no price is left out
//   of a USD total, and the card says how many chains it leaves out. Amounts of different native coins are never
//   added.
// - The fee card exists only in `deduct` mode.
import type { Chain, ChainOk, Overview } from '../../lib/api';
import { chargeTotals } from '../../lib/charges';
import { formatCount, formatUsd, toBigInt, usdCents } from '../../lib/format';

/** The tone of the status badge of a card. */
export type SummaryTone = 'neutral' | 'success' | 'warning';

export interface SummaryCard {
  id: 'chains' | 'relays' | 'pending' | 'gas' | 'fees';
  label: string;
  /** The primary number, formatted. A USD value carries its own `$`, so no card has a unit. */
  value: string;
  /** One supporting line. */
  hint: string;
  /** A status badge, or null. */
  status: { tone: SummaryTone; text: string } | null;
}

export interface SummaryView {
  cards: SummaryCard[];
  /** The names of the chains that the Worker could not check, in chain order. The totals leave them out. */
  unchecked: string[];
}

function plural(count: number, one: string, many: string): string {
  return `${formatCount(count)} ${count === 1 ? one : many}`;
}

/** A list of names as text: `Base`, `Base and Arc`, `Base, Arc and Polygon`. */
export function namesText(names: readonly string[]): string {
  switch (names.length) {
    case 0:
      return '';
    case 1:
      return names[0] ?? '';
    default:
      return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1] ?? ''}`;
  }
}

function isOk(chain: Chain): chain is ChainOk {
  return chain.status === 'ok';
}

/**
 * The state of one chain for the chain count. A chain that needs an operator (gas low or critical, or not checked)
 * counts there first, then a paused chain, so the three parts add up to the count of chains.
 */
export type ChainState = 'in-order' | 'attention' | 'paused';

export function chainState(chain: Chain): ChainState {
  if (chain.status !== 'ok' || chain.gas.level !== 'ok') return 'attention';
  if (chain.control !== null && chain.control.paused) return 'paused';
  return 'in-order';
}

function chainsCard(chains: readonly Chain[]): SummaryCard {
  const counts = { 'in-order': 0, attention: 0, paused: 0 };
  for (const chain of chains) counts[chainState(chain)] += 1;
  const parts: string[] = [];
  if (counts['in-order'] > 0) parts.push(`${formatCount(counts['in-order'])} in order`);
  if (counts.attention > 0) parts.push(`${formatCount(counts.attention)} need attention`);
  if (counts.paused > 0) parts.push(`${formatCount(counts.paused)} paused`);
  let hint: string;
  switch (true) {
    case chains.length === 0:
      hint = 'The Worker serves no chain.';
      break;
    case counts['in-order'] === chains.length:
      hint = 'All in order.';
      break;
    default:
      hint = `${parts.join(', ')}.`;
  }
  return { id: 'chains', label: 'Chains', value: formatCount(chains.length), hint, status: null };
}

/** The value of a card whose chains could all not be checked: no number, never zero. */
export const NOT_CHECKED = 'Not checked';
/** The value of a USD card when no chain of its total has a price. */
export const NO_PRICE = 'No price';

/** False when the value of a card is words in place of a number. The card then shows it smaller and quieter. */
export function hasNumber(card: Pick<SummaryCard, 'value'>): boolean {
  return card.value !== NOT_CHECKED && card.value !== NO_PRICE;
}

function relaysCard(chains: readonly Chain[], ok: readonly ChainOk[]): SummaryCard {
  const label = 'Relays in the last 24 h';
  if (chains.length > 0 && ok.length === 0) {
    return { id: 'relays', label, value: NOT_CHECKED, hint: 'No chain was checked.', status: null };
  }
  let day = 0;
  let succeeded = 0;
  let reverted = 0;
  let expired = 0;
  for (const chain of ok) {
    day += chain.stats.relaysLast24h;
    succeeded += chain.stats.relays.succeeded;
    reverted += chain.stats.relays.reverted;
    expired += chain.stats.relays.expired;
  }
  const hint =
    `All time: ${formatCount(succeeded)} succeeded, ${formatCount(reverted)} reverted, ` +
    `${formatCount(expired)} expired.`;
  return { id: 'relays', label, value: formatCount(day), hint, status: null };
}

function pendingCard(chains: readonly Chain[], ok: readonly ChainOk[]): SummaryCard {
  const label = 'Pending relays';
  if (chains.length > 0 && ok.length === 0) {
    return { id: 'pending', label, value: NOT_CHECKED, hint: 'No chain was checked.', status: null };
  }
  let total = 0;
  let top: ChainOk | null = null;
  for (const chain of ok) {
    total += chain.stats.pending;
    // The first chain in chain order wins a tie.
    if (chain.stats.pending > 0 && (top === null || chain.stats.pending > top.stats.pending)) top = chain;
  }
  let hint = 'No relay is pending.';
  if (top !== null) {
    hint =
      top.stats.pending === total ? `All on ${top.name}.` : `Most on ${top.name}: ${formatCount(top.stats.pending)}.`;
  }
  return { id: 'pending', label, value: formatCount(total), hint, status: null };
}

/** `2 chains have no price and are not in the total.` */
function noPriceText(count: number): string {
  return count === 1
    ? '1 chain has no price and is not in the total.'
    : `${formatCount(count)} chains have no price and are not in the total.`;
}

function gasCard(chains: readonly Chain[], ok: readonly ChainOk[]): SummaryCard {
  const label = 'Gas spent';
  if (chains.length > 0 && ok.length === 0) {
    return { id: 'gas', label, value: NOT_CHECKED, hint: 'No chain was checked.', status: null };
  }
  let total = 0n;
  let priced = 0;
  let unpriced = 0;
  for (const chain of ok) {
    const wei = toBigInt(chain.stats.gasSpentWei) ?? 0n;
    const cents = usdCents(wei, chain.native.decimals, chain.native.priceUsd);
    if (cents === null) {
      // A chain that spent nothing needs no price.
      if (wei > 0n) unpriced += 1;
      continue;
    }
    total += cents;
    priced += 1;
  }
  if (unpriced > 0 && priced === 0) {
    return { id: 'gas', label, value: NO_PRICE, hint: noPriceText(unpriced), status: null };
  }
  const hint = unpriced > 0 ? noPriceText(unpriced) : 'All time, at the current price of each native coin.';
  // `≈` because the price is the current one, not the price at the time of each transaction.
  const value = formatUsd(total, { approximate: total > 0n });
  return { id: 'gas', label, value, hint, status: null };
}

/** Fees taken less gas used, over the charged relays of every checked chain. */
function feesCard(chains: readonly Chain[], ok: readonly ChainOk[]): SummaryCard {
  const label = 'Fees less gas';
  if (chains.length > 0 && ok.length === 0) {
    return { id: 'fees', label, value: NOT_CHECKED, hint: 'No chain was checked.', status: null };
  }
  let net = 0n;
  let relays = 0;
  let charged = 0;
  let unpriced = 0;
  for (const chain of ok) {
    const totals = chargeTotals(chain.stats.charges, chain.native, chain.tokens);
    if (totals === null) continue;
    charged += 1;
    if (totals.net === null) {
      unpriced += 1;
      continue;
    }
    net += totals.net;
    relays += totals.relays;
  }
  if (charged === 0) {
    return { id: 'fees', label, value: '$0.00', hint: 'No relay was charged yet.', status: null };
  }
  if (unpriced === charged) {
    return { id: 'fees', label, value: NO_PRICE, hint: noPriceText(unpriced), status: null };
  }
  const hint = unpriced > 0 ? noPriceText(unpriced) : `Of ${plural(relays, 'charged relay', 'charged relays')}.`;
  let status: SummaryCard['status'];
  switch (true) {
    case net > 0n:
      status = { tone: 'success', text: 'Gain' };
      break;
    case net < 0n:
      status = { tone: 'warning', text: 'Loss' };
      break;
    default:
      status = { tone: 'neutral', text: 'Even' };
  }
  return { id: 'fees', label, value: formatUsd(net, { signed: true }), hint, status };
}

/** The summary row of an overview. */
export function summaryView(overview: Pick<Overview, 'chains' | 'mode'>): SummaryView {
  const { chains } = overview;
  const ok = chains.filter(isOk);
  const cards = [chainsCard(chains), relaysCard(chains, ok), pendingCard(chains, ok), gasCard(chains, ok)];
  if (overview.mode === 'deduct') cards.push(feesCard(chains, ok));
  return { cards, unchecked: chains.filter(chain => !isOk(chain)).map(chain => chain.name) };
}

/** The note under the row when a total leaves out chains: `The totals leave out Optimism: the Worker could not check it.` */
export function uncheckedText(names: readonly string[]): string | null {
  switch (names.length) {
    case 0:
      return null;
    case 1:
      return `The totals leave out ${namesText(names)}: the Worker could not check it.`;
    default:
      return `The totals leave out ${namesText(names)}: the Worker could not check them.`;
  }
}
