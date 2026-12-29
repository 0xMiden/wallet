/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';

import { mimeMessage } from '../src/alerts/gmail';
import { lowGasEmail, type LowGasItem } from '../src/alerts/message';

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

const email = (items: LowGasItem[]) => lowGasEmail({ items, dashboardUrl: DASHBOARD, relayer: RELAYER, threshold: 10 });

describe('lowGasEmail', () => {
  it('starts the subject with `Reminder: ` only when each chain is a reminder', () => {
    const reminder = item({ kind: 'reminder' });
    expect(email([reminder, item({ chainId: 10, kind: 'reminder' })]).subject).toMatch(/^Reminder: /);
    expect(email([reminder, item({ chainId: 10 })]).subject).not.toContain('Reminder');
  });

  it('writes the full text of one chain', () => {
    const { subject, text } = email([item({})]);
    expect(subject).toContain('Base (8 relays left)');
    expect(text).toContain('Base (chain 8453)');
    expect(text).toContain('Relays left: 8');
    expect(text).toContain('Gas balance: 0.0021 ETH');
    expect(text).toContain(RELAYER);
    expect(text).toContain(DASHBOARD);
  });

  it('keeps a chain name with a line break or a control character on one line', () => {
    const name = 'Base\r\nBcc: evil@attacker.test\u0000\u2028X\tY\u0085Z';
    const { subject, text } = email([item({ chainName: name, gasBalance: '1 ETH\nInjected: line' })]);
    expect(subject).toContain('Base Bcc: evil@attacker.test X Y Z (8 relays left)');
    expect(text).toContain('\nBase Bcc: evil@attacker.test X Y Z (chain 8453)\n');
    expect(text).not.toMatch(/\nInjected:/);
    // The subject goes into a header with no refusal.
    expect(() => mimeMessage({ from: 'ops@miden.team', to: ['a@miden.team'], subject, text })).not.toThrow();
  });
});
