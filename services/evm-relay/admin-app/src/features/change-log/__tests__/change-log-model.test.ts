// The change log rules: the sentence of each action, the values, the day groups and the paged read.
import { describe, expect, test } from '@jest/globals';

import type { AuditEntry } from '../../../lib/api';
import {
  INITIAL_LOG,
  changeKind,
  changeSentence,
  changeValues,
  changeValuesLabel,
  countText,
  dayLabel,
  groupByDay,
  logReducer,
  type LogState
} from '../change-log-model';

function entry(patch: Partial<AuditEntry> = {}): AuditEntry {
  return {
    id: 'a1',
    at: new Date(2026, 11, 16, 10, 0).getTime(),
    by: 'ops@miden.team',
    chainId: 5042,
    chainName: 'Arc',
    action: 'chain_paused',
    before: null,
    after: null,
    details: [],
    ...patch
  };
}

describe('changeSentence', () => {
  test.each([
    [{ action: 'chain_paused' }, 'Paused deposits on Arc'],
    [{ action: 'chain_resumed' }, 'Resumed deposits on Arc'],
    [{ action: 'targets_set', chainName: 'Base' }, 'Changed the allowed contracts of Base'],
    [{ action: 'targets_reset', chainName: 'Base' }, 'Reset the allowed contracts of Base to the deploy config'],
    [{ action: 'gas_mode_set', chainId: null, chainName: null, after: 'deduct' }, 'Set the gas mode to Deduct'],
    [{ action: 'gas_mode_reset', chainId: null, chainName: null }, 'Reset the gas mode to the deploy config'],
    [{ action: 'rpc_set', chainName: 'Base' }, 'Set the RPC endpoint of Base'],
    [{ action: 'rpc_removed', chainName: 'Linea' }, 'Removed the RPC endpoint of Linea'],
    [{ action: 'rebalance_started', chainName: 'Base' }, 'Started a rebalance on Base'],
    [{ action: 'gas_bridge_started', chainId: 1, chainName: 'Ethereum' }, 'Started a gas bridge from Ethereum'],
    [{ action: 'rpc_set', chainName: null, chainId: 59144 }, 'Set the RPC endpoint of chain 59144'],
    [{ action: 'alert_sender_connected', chainId: null, chainName: null }, 'Connected the alert sender'],
    [{ action: 'alert_sender_disconnected', chainId: null, chainName: null }, 'Disconnected the alert sender']
  ])('%j', (patch, sentence) => {
    expect(changeSentence(entry(patch))).toBe(sentence);
  });

  test('an unknown action shows its raw name', () => {
    expect(changeSentence(entry({ action: 'fee_cap_set' }))).toBe('fee_cap_set on Arc');
    expect(changeSentence(entry({ action: 'fee_cap_set', chainId: null, chainName: null }))).toBe('fee_cap_set');
    expect(changeKind('fee_cap_set')).toBe('other');
  });

  test('the kinds', () => {
    expect(changeKind('chain_paused')).toBe('pause');
    expect(changeKind('chain_resumed')).toBe('resume');
    expect(changeKind('targets_reset')).toBe('targets');
    expect(changeKind('gas_mode_set')).toBe('gas-mode');
    expect(changeKind('rpc_removed')).toBe('rpc');
    expect(changeKind('rebalance_started')).toBe('rebalance');
    expect(changeKind('gas_bridge_started')).toBe('bridge');
    expect(changeKind('alert_sender_connected')).toBe('sender');
    expect(changeKind('alert_sender_disconnected')).toBe('sender');
  });
});

describe('changeValues', () => {
  test('before and after, after alone, and a removed value', () => {
    expect(changeValues(entry({ before: 'a.example.org', after: 'b.example.org' }))).toEqual({
      before: 'a.example.org',
      after: 'b.example.org'
    });
    expect(changeValues(entry({ after: 'b.example.org' }))).toEqual({ before: null, after: 'b.example.org' });
    expect(changeValues(entry({ before: 'a.example.org' }))).toEqual({ before: 'a.example.org', after: 'none' });
    expect(changeValues(entry())).toBeNull();
  });

  test('a gas mode shows in words', () => {
    expect(changeValues(entry({ action: 'gas_mode_set', before: 'sponsor', after: 'deduct' }))).toEqual({
      before: 'Sponsor',
      after: 'Deduct'
    });
  });

  test('the label for a screen reader', () => {
    expect(changeValuesLabel({ before: 'Sponsor', after: 'Deduct' })).toBe('from Sponsor to Deduct');
    expect(changeValuesLabel({ before: null, after: '3 contracts' })).toBe('to 3 contracts');
  });
});

describe('the day groups', () => {
  const now = new Date(2026, 11, 16, 15, 0).getTime();

  test('today, yesterday, then the date', () => {
    expect(dayLabel(new Date(2026, 11, 16, 1, 0).getTime(), now)).toBe('Today');
    expect(dayLabel(new Date(2026, 11, 15, 23, 0).getTime(), now)).toBe('Yesterday');
    expect(dayLabel(new Date(2026, 11, 10, 9, 0).getTime(), now)).not.toMatch(/Today|Yesterday|2026/);
    expect(dayLabel(new Date(2025, 11, 10, 9, 0).getTime(), now)).toMatch(/2025/);
  });

  test('entries of one day go in one group, in order', () => {
    const groups = groupByDay(
      [
        entry({ id: '1', at: new Date(2026, 11, 16, 12).getTime() }),
        entry({ id: '2', at: new Date(2026, 11, 16, 9).getTime() }),
        entry({ id: '3', at: new Date(2026, 11, 14, 9).getTime() })
      ],
      now
    );
    expect(groups.map(group => [group.label, group.entries.map(item => item.id)])).toEqual([
      ['Today', ['1', '2']],
      [expect.any(String), ['3']]
    ]);
  });
});

describe('logReducer', () => {
  const page = (ids: string[], nextCursor: string | null) => ({ entries: ids.map(id => entry({ id })), nextCursor });
  const ids = (state: LogState) => state.entries.map(item => item.id);

  test('the first read fills the list', () => {
    let state = logReducer(INITIAL_LOG, { type: 'refresh-start' });
    expect(state).toMatchObject({ phase: 'loading', refreshing: true });
    state = logReducer(state, { type: 'refresh-done', page: page(['3', '2'], 'c1') });
    expect(state).toMatchObject({ phase: 'ready', pages: 1, nextCursor: 'c1', refreshing: false, error: null });
    expect(countText(state)).toBe('2 changes shown');
  });

  test('a failed first read, then a retry', () => {
    let state = logReducer(INITIAL_LOG, { type: 'refresh-failed', text: 'The Worker did not answer.' });
    expect(state).toMatchObject({ phase: 'failed', error: 'The Worker did not answer.' });
    state = logReducer(state, { type: 'refresh-done', page: page([], null) });
    expect(state).toMatchObject({ phase: 'ready', error: null, entries: [] });
    expect(countText(state)).toBe('0 changes');
  });

  test('a failed refresh keeps the list on screen', () => {
    let state = logReducer(INITIAL_LOG, { type: 'refresh-done', page: page(['1'], null) });
    state = logReducer(state, { type: 'refresh-failed', text: 'x' });
    expect(state).toMatchObject({ phase: 'ready', error: 'x' });
    expect(ids(state)).toEqual(['1']);
    expect(countText(state)).toBe('1 change');
  });

  test('load more appends the next page and keeps each entry once', () => {
    let state = logReducer(INITIAL_LOG, { type: 'refresh-done', page: page(['5', '4'], 'c1') });
    state = logReducer(state, { type: 'more-start' });
    expect(state.loadingMore).toBe(true);
    state = logReducer(state, { type: 'more-done', page: page(['4', '3'], null) });
    expect(ids(state)).toEqual(['5', '4', '3']);
    expect(state).toMatchObject({ pages: 2, nextCursor: null, loadingMore: false });
  });

  test('a failed load more keeps the list and its cursor', () => {
    let state = logReducer(INITIAL_LOG, { type: 'refresh-done', page: page(['2'], 'c1') });
    state = logReducer(state, { type: 'more-start' });
    state = logReducer(state, { type: 'more-failed', text: 'x' });
    expect(state).toMatchObject({ loadingMore: false, moreError: 'x', nextCursor: 'c1' });
  });

  test('a refresh with one page takes the new page and its cursor', () => {
    let state = logReducer(INITIAL_LOG, { type: 'refresh-done', page: page(['2', '1'], 'c1') });
    state = logReducer(state, { type: 'refresh-done', page: page(['3', '2'], 'c2') });
    expect(ids(state)).toEqual(['3', '2']);
    expect(state.nextCursor).toBe('c2');
  });

  test('a refresh with more pages puts the new entries on top and keeps the cursor', () => {
    let state = logReducer(INITIAL_LOG, { type: 'refresh-done', page: page(['4', '3'], 'c1') });
    state = logReducer(state, { type: 'more-done', page: page(['2', '1'], 'c2') });
    state = logReducer(state, { type: 'refresh-done', page: page(['5', '4'], 'cx') });
    expect(ids(state)).toEqual(['5', '4', '3', '2', '1']);
    expect(state).toMatchObject({ pages: 2, nextCursor: 'c2' });
  });

  test('an old Worker stops the card', () => {
    const state = logReducer(logReducer(INITIAL_LOG, { type: 'refresh-start' }), { type: 'old' });
    expect(state).toMatchObject({ phase: 'old', refreshing: false, entries: [] });
  });
});
