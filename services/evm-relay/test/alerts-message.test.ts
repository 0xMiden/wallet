/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';

import { mimeMessage } from '../src/alerts/gmail';
import { LINE_WIDTH, lowGasEmail, oneLine, testEmail, wrap, type LowGasItem } from '../src/alerts/message';
import { ALERT_THRESHOLD_RELAYS } from '../src/alerts/rule';

const DASHBOARD = 'https://relay-admin.miden.team/admin/';
const RELAYER = '0x1234567890abcdef1234567890abcdef12345678';

const item = (overrides: Partial<LowGasItem>): LowGasItem => ({
  chainId: 8453,
  chainName: 'Base',
  relaysLeft: 8,
  gasBalance: '0.0021 ETH',
  kind: 'low',
  ...overrides
});

const email = (items: LowGasItem[]) =>
  lowGasEmail({ items, dashboardUrl: DASHBOARD, relayer: RELAYER, threshold: ALERT_THRESHOLD_RELAYS });

/** The lines of a text, with no line longer than the width unless it is one word. */
function expectShortLines(text: string): void {
  for (const line of text.split('\n')) {
    if (line.length > LINE_WIDTH) expect(line.trim()).not.toContain(' ');
  }
}

describe('lowGasEmail', () => {
  it('names the one chain in the subject', () => {
    expect(email([item({})]).subject).toBe('EVM relay: low gas on Base (8 relays left)');
  });

  it('uses the singular for one relay and a whole number of relays', () => {
    expect(email([item({ relaysLeft: 1 })]).subject).toBe('EVM relay: low gas on Base (1 relay left)');
    expect(email([item({ relaysLeft: 1.9 })]).subject).toBe('EVM relay: low gas on Base (1 relay left)');
    expect(email([item({ relaysLeft: 0 })]).subject).toBe('EVM relay: low gas on Base (0 relays left)');
    expect(email([item({ relaysLeft: -3 })]).subject).toBe('EVM relay: low gas on Base (0 relays left)');
  });

  it('gives the number of chains in the subject for more than one chain', () => {
    const items = [item({}), item({ chainId: 42161, chainName: 'Arbitrum' }), item({ chainId: 10, chainName: 'OP' })];
    expect(email(items).subject).toBe('EVM relay: low gas on 3 chains');
  });

  it('starts the subject with `Reminder: ` only when each chain is a reminder', () => {
    expect(email([item({ kind: 'reminder' })]).subject).toBe('Reminder: EVM relay: low gas on Base (8 relays left)');
    expect(email([item({ kind: 'reminder' }), item({ chainId: 10, kind: 'reminder' })]).subject).toBe(
      'Reminder: EVM relay: low gas on 2 chains'
    );
    expect(email([item({ kind: 'reminder' }), item({ chainId: 10 })]).subject).toBe('EVM relay: low gas on 2 chains');
  });

  it('writes the full text of one chain', () => {
    expect(email([item({})]).text).toBe(
      [
        'The relayer gas can pay for 10 or fewer relays on 1 chain.',
        '',
        'Base (chain 8453)',
        '  Relays left: 8',
        '  Gas balance: 0.0021 ETH',
        '  Status: low',
        '',
        'Send native gas to the relayer address',
        '0x1234567890abcdef1234567890abcdef12345678 on each chain, or use Rebalance in',
        'the dashboard.',
        '',
        `Dashboard: ${DASHBOARD}`,
        '',
        'You get this email because low-gas alerts are on for your account. To turn',
        'them off, open the dashboard and use the bell in the top bar.',
        ''
      ].join('\n')
    );
  });

  it('writes `chain <id>` for a chain with no name and leaves out a gas balance that is not known', () => {
    const { subject, text } = email([item({ chainId: 1234, chainName: null, gasBalance: null, relaysLeft: 3 })]);
    expect(subject).toBe('EVM relay: low gas on chain 1234 (3 relays left)');
    expect(text).toContain('\n\nchain 1234\n  Relays left: 3\n  Status: low\n\n');
    expect(text).not.toContain('Gas balance');
  });

  it('marks each kind in a mixed email', () => {
    const { text } = email([
      item({ kind: 'reminder' }),
      item({ chainId: 42161, chainName: 'Arbitrum', relaysLeft: 2, gasBalance: '0.0001 ETH' })
    ]);
    expect(text.startsWith('The relayer gas can pay for 10 or fewer relays on 2 chains.\n')).toBe(true);
    expect(text).toContain(
      'Base (chain 8453)\n  Relays left: 8\n  Gas balance: 0.0021 ETH\n  Status: still low (reminder)'
    );
    expect(text).toContain('Arbitrum (chain 42161)\n  Relays left: 2\n  Gas balance: 0.0001 ETH\n  Status: low');
  });

  it('starts a reminder-only text with `Reminder:`', () => {
    const { text } = email([item({ kind: 'reminder' })]);
    expect(text.startsWith('Reminder: the relayer gas can still pay for 10 or fewer relays on 1 chain.\n')).toBe(true);
  });

  it('keeps a chain name with a line break or a control character on one line', () => {
    const name = 'Base\r\nBcc: evil@attacker.test\u0000\u2028X\tY\u0085Z';
    const { subject, text } = email([item({ chainName: name, gasBalance: '1 ETH\nInjected: line' })]);
    expect(subject).toBe('EVM relay: low gas on Base Bcc: evil@attacker.test X Y Z (8 relays left)');
    expect(text).toContain('\nBase Bcc: evil@attacker.test X Y Z (chain 8453)\n');
    expect(text).toContain('\n  Gas balance: 1 ETH Injected: line\n');
    expect(text).not.toMatch(/\nBcc:/);
    expect(text).not.toMatch(/\nInjected:/);
    // The subject goes into a header with no refusal.
    expect(() => mimeMessage({ from: 'ops@miden.team', to: ['a@miden.team'], subject, text })).not.toThrow();
  });

  it('writes `chain <id>` for a name that is only spaces or control characters', () => {
    expect(email([item({ chainName: ' \r\n\t ' })]).subject).toBe('EVM relay: low gas on chain 8453 (8 relays left)');
  });

  it('cuts a long chain name', () => {
    const { subject } = email([item({ chainName: 'N'.repeat(500) })]);
    expect(subject).toBe(`EVM relay: low gas on ${'N'.repeat(40)} (8 relays left)`);
  });

  it('keeps the lines short and holds only the public values', () => {
    const items = Array.from({ length: 6 }, (_value, index) =>
      item({ chainId: index + 1, chainName: `Chain number ${index + 1}`, kind: index % 2 === 0 ? 'low' : 'reminder' })
    );
    const { text } = email(items);
    expectShortLines(text);
    expect(text).toContain(RELAYER);
    expect(text).not.toMatch(/<[a-z]/i);
  });

  it('refuses an empty list', () => {
    expect(() => email([])).toThrow('A low-gas email needs one or more chains.');
  });
});

describe('testEmail', () => {
  it('writes the test message', () => {
    const { subject, text } = testEmail({ dashboardUrl: DASHBOARD, to: 'alice@miden.team' });
    expect(subject).toBe('EVM relay: test of the low-gas alerts');
    expect(text.startsWith('This is a test of the low-gas alerts of the EVM relay. No chain is low.\n')).toBe(true);
    expect(text).toContain('The test went to alice@miden.team.');
    expect(text).toContain(`Dashboard: ${DASHBOARD}`);
    expectShortLines(text);
  });

  it('keeps the recipient and the URL on one line', () => {
    const { text } = testEmail({ dashboardUrl: `${DASHBOARD}\nX: y`, to: 'a@miden.team\r\nBcc: b@x.test' });
    expect(text).not.toMatch(/\nX: y/);
    expect(text).not.toMatch(/\nBcc:/);
  });
});

describe('oneLine and wrap', () => {
  it('replaces control characters and collapses spaces', () => {
    expect(oneLine('  a\r\n\tb\u0000c\u007fd\u2029e  ')).toBe('a b c d e');
    expect(oneLine('abcdef', 3)).toBe('abc');
    expect(oneLine('🔥🔥🔥', 2)).toBe('🔥🔥');
  });

  it('wraps between words and keeps a long word whole', () => {
    expect(wrap('aaa bbb ccc', 7)).toBe('aaa bbb\nccc');
    expect(wrap(`x ${'y'.repeat(90)} z`, 10)).toBe(`x\n${'y'.repeat(90)}\nz`);
    expect(wrap('')).toBe('');
  });
});
