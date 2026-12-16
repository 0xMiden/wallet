// The rows of the chain configuration. Run: yarn admin:test (in services/evm-relay).
import { describe, expect, test } from '@jest/globals';

import type { Chain, ChainControl } from '../../../lib/api';
import {
  CONTROLS_ABSENT_TEXT,
  NO_CHANGE_TEXT,
  configRow,
  configRows,
  configSummary,
  lastChangeText
} from '../config-model';
import { RPC_OLD_TEXT } from '../rpc-model';

const NOW = 1_800_000_000_000;
const A = `0x${'a1'.repeat(20)}`;

function control(patch: Partial<ChainControl> = {}): ChainControl {
  return {
    paused: false,
    pausedChange: null,
    targets: { source: 'deploy', rules: true, list: [{ address: A, label: null }], deploy: [A], change: null },
    ...patch
  };
}

function chain(chainControl: ChainControl | null, controlAbsent = false): Chain {
  return {
    chainId: 8453,
    name: 'Base',
    explorerTxUrl: null,
    explorerAddressUrl: null,
    control: chainControl,
    controlAbsent,
    rpc: null,
    status: 'unavailable',
    unavailable: true
  };
}

describe('configRow', () => {
  test('a running chain with the targets of the deploy config', () => {
    expect(configRow(chain(control()), NOW)).toEqual({
      chainId: 8453,
      name: 'Base',
      idText: 'Chain ID 8453',
      deposits: { kind: 'running', tone: 'success', text: 'Running', detail: null },
      targets: { kind: 'ok', line: '1 contract allowed', source: 'From the deploy config.' },
      last: NO_CHANGE_TEXT,
      pause: { enabled: true, reason: null, text: 'Pause', label: 'Pause deposits on Base', paused: false },
      edit: { enabled: true, reason: null, text: 'Edit', label: 'Edit the targets of Base' },
      rpc: { kind: 'old', text: RPC_OLD_TEXT }
    });
  });

  test('a paused chain: the same words as the chain card (Paused, who and when) and Resume', () => {
    const paused = control({
      paused: true,
      pausedChange: { operator: 'operator-a@miden.team', at: NOW - 18 * 60_000 }
    });
    const row = configRow(chain(paused), NOW);
    expect(row.deposits).toEqual({
      kind: 'paused',
      tone: 'neutral',
      text: 'Paused',
      detail: 'Paused by operator-a@miden.team, 18 min ago'
    });
    expect(row.pause).toMatchObject({ text: 'Resume', label: 'Resume deposits on Base', paused: true });
    expect(row.last).toBe('Paused by operator-a@miden.team, 18 min ago');
  });

  test('controls that the Worker could not read: the sentence of the chain card, and disabled actions', () => {
    const row = configRow(chain(null), NOW);
    expect(row.deposits).toEqual({ kind: 'unread', text: 'Could not read the controls' });
    expect(row.targets).toEqual({ kind: 'unread', text: 'Could not read the controls' });
    expect(row.pause).toMatchObject({ enabled: false, reason: 'Could not read the controls' });
    expect(row.edit).toMatchObject({ enabled: false, reason: 'Could not read the controls' });
  });

  test('a Worker with no controls: one sentence, no actions', () => {
    const row = configRow(chain(null, true), NOW);
    expect(row.deposits).toEqual({ kind: 'absent', text: CONTROLS_ABSENT_TEXT });
    expect(row.pause).toBeNull();
    expect(row.edit).toBeNull();
  });

  test('a list set here: the source names who and when', () => {
    const set = control({
      targets: {
        source: 'dashboard',
        rules: true,
        list: [{ address: A, label: null }],
        deploy: [A],
        change: { operator: 'ops@miden.team', at: NOW - 60_000 }
      }
    });
    expect(configRow(chain(set), NOW).targets).toEqual({
      kind: 'ok',
      line: '1 of 1 contract allowed',
      source: 'Set here by ops@miden.team, 1 min ago.'
    });
  });
});

describe('lastChangeText', () => {
  const pause = { operator: 'a@miden.team', at: NOW - 10 * 60_000 };
  const targets = { operator: 'b@miden.team', at: NOW - 2 * 60_000 };
  const withTargets = (paused: boolean, change = targets) =>
    control({ paused, pausedChange: pause, targets: { ...control().targets, change } });

  test('the newest of the two changes', () => {
    expect(lastChangeText(withTargets(false), NOW)).toBe('Targets changed by b@miden.team, 2 min ago');
    const older = { operator: 'b@miden.team', at: NOW - 60 * 60_000 };
    expect(lastChangeText(withTargets(false, older), NOW)).toBe('Resumed by a@miden.team, 10 min ago');
    expect(lastChangeText(withTargets(true, older), NOW)).toBe('Paused by a@miden.team, 10 min ago');
  });

  test('no change', () => {
    expect(lastChangeText(control(), NOW)).toBe(NO_CHANGE_TEXT);
  });
});

describe('configRows and configSummary', () => {
  test('the count line', () => {
    const rows = configRows([chain(control()), chain(control({ paused: true }))], NOW);
    expect(configSummary(rows)).toBe('2 chains, 1 paused');
    expect(configSummary(rows.slice(0, 1))).toBe('1 chain');
    expect(configSummary([])).toBe('0 chains');
  });
});
