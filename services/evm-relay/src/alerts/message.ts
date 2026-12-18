// The texts of the alert emails. Pure: plain text only, no HTML.
//
// Each value from outside (a chain name, a gas balance, the relayer address, the dashboard URL, an email address) goes
// through `oneLine`: a control character or a line break becomes a space, so no value can add a line or a header.
// The emails hold no secret: the relayer ADDRESS is public, and no key, RPC URL or token goes into a text. The lines are
// at most LINE_WIDTH characters, except a single word that is longer (for example a long URL).
import { isControlCodePoint } from './text';

/** The longest line of the email text, where the content allows. */
export const LINE_WIDTH = 78;
/** The longest chain name in an email, in characters. A longer name is cut. */
export const MAX_CHAIN_NAME = 40;
/** The longest other value from outside in an email, in characters. A longer value is cut. */
const MAX_VALUE = 200;

export interface LowGasItem {
  chainId: number;
  /** The display name of the chain, or null when the Worker does not know it. */
  chainName: string | null;
  relaysLeft: number;
  /** The gas balance, already formatted (for example "0.0021 ETH"), or null when it is not known. */
  gasBalance: string | null;
  kind: 'low' | 'reminder';
}

export interface EmailText {
  subject: string;
  text: string;
}

const FOOTER =
  'You get this email because low-gas alerts are on for your account. To turn them off, open the dashboard and use ' +
  'the bell in the top bar.';

/**
 * The value on one line: each control character (CR and LF included) becomes a space, the spaces are collapsed, and
 * the value is cut at `max` characters.
 */
export function oneLine(value: string, max: number = MAX_VALUE): string {
  let clean = '';
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    clean += codePoint !== undefined && isControlCodePoint(codePoint) ? ' ' : character;
  }
  const collapsed = clean.replace(/\s+/g, ' ').trim();
  const characters = Array.from(collapsed);
  return characters.length > max ? characters.slice(0, max).join('').trimEnd() : collapsed;
}

/** The text in lines of at most `width` characters, cut between words. A word longer than `width` has its own line. */
export function wrap(text: string, width: number = LINE_WIDTH): string {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (word === '') continue;
    if (line === '') line = word;
    else if (line.length + 1 + word.length <= width) line += ` ${word}`;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line !== '') lines.push(line);
  return lines.join('\n');
}

/** The relays left as a whole number, never below 0. */
function wholeRelays(relaysLeft: number): number {
  return Number.isFinite(relaysLeft) ? Math.max(0, Math.floor(relaysLeft)) : 0;
}

/** "1 relay left" or "8 relays left". */
function relaysLeftText(relaysLeft: number): string {
  const count = wholeRelays(relaysLeft);
  return `${count} ${count === 1 ? 'relay' : 'relays'} left`;
}

/** "1 chain" or "3 chains". */
function chainsText(count: number): string {
  return `${count} ${count === 1 ? 'chain' : 'chains'}`;
}

/** The chain name on one line, or null when there is no name or nothing stays after the clean-up. */
function chainNameOf(item: LowGasItem): string | null {
  if (item.chainName === null) return null;
  const name = oneLine(item.chainName, MAX_CHAIN_NAME);
  return name === '' ? null : name;
}

/** The name of the chain for a subject: its name, or `chain <id>`. */
function chainLabel(item: LowGasItem): string {
  return chainNameOf(item) ?? `chain ${item.chainId}`;
}

/** The block of one chain. */
function chainBlock(item: LowGasItem): string {
  const name = chainNameOf(item);
  const lines = [name === null ? `chain ${item.chainId}` : `${name} (chain ${item.chainId})`];
  lines.push(`  Relays left: ${wholeRelays(item.relaysLeft)}`);
  const balance = item.gasBalance === null ? '' : oneLine(item.gasBalance);
  if (balance !== '') lines.push(`  Gas balance: ${balance}`);
  lines.push(item.kind === 'reminder' ? '  Status: still low (reminder)' : '  Status: low');
  return lines.join('\n');
}

/**
 * The email of the chains that are low. The subject names the one chain, or the number of chains. When each item is a
 * reminder, the subject starts with `Reminder: `. It throws an Error with a fixed message when `items` is empty.
 */
export function lowGasEmail(input: {
  items: readonly LowGasItem[];
  dashboardUrl: string;
  relayer: string;
  threshold: number;
}): EmailText {
  const [first, ...others] = input.items;
  if (first === undefined) throw new Error('A low-gas email needs one or more chains.');
  const reminderOnly = input.items.every(item => item.kind === 'reminder');
  const prefix = reminderOnly ? 'Reminder: ' : '';
  const subject =
    others.length === 0
      ? `${prefix}EVM relay: low gas on ${chainLabel(first)} (${relaysLeftText(first.relaysLeft)})`
      : `${prefix}EVM relay: low gas on ${chainsText(input.items.length)}`;
  const opening = reminderOnly
    ? `Reminder: the relayer gas can still pay for ${input.threshold} or fewer relays on ` +
      `${chainsText(input.items.length)}.`
    : `The relayer gas can pay for ${input.threshold} or fewer relays on ${chainsText(input.items.length)}.`;
  const action =
    `Send native gas to the relayer address ${oneLine(input.relayer)} on each chain, or use Rebalance in the ` +
    'dashboard.';
  const text = [
    wrap(opening),
    ...input.items.map(chainBlock),
    wrap(action),
    wrap(`Dashboard: ${oneLine(input.dashboardUrl)}`),
    wrap(FOOTER)
  ].join('\n\n');
  return { subject, text: `${text}\n` };
}

/** The test email that an operator sends from the dashboard to `to`. */
export function testEmail(input: { dashboardUrl: string; to: string }): EmailText {
  const text = [
    wrap('This is a test of the low-gas alerts of the EVM relay. No chain is low.'),
    wrap(`The test went to ${oneLine(input.to)}.`),
    wrap(`Dashboard: ${oneLine(input.dashboardUrl)}`),
    wrap('You get this email because an operator sent a test of the alerts from the dashboard.')
  ].join('\n\n');
  return { subject: 'EVM relay: test of the low-gas alerts', text: `${text}\n` };
}
