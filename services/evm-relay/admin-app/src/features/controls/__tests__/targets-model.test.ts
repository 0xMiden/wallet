// The model of the targets editor: the draft, its checks and the summary of the change. Run: yarn admin:test.
import { describe, expect, test } from '@jest/globals';

import type { TargetsView } from '../../../lib/api';
import {
  MAX_TARGETS,
  allowedCount,
  changeSummary,
  checkDraft,
  compareTargets,
  draftChanged,
  effectiveList,
  initialDraft,
  lastContractText,
  normalizeAddress,
  normalizeLabel,
  reduceDraft,
  saveRequest,
  staleEntries,
  targetsKey
} from '../targets-model';
import type { Draft, DraftEvent } from '../targets-model';

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const A = addr(0xa1);
const B = addr(0xb2);
const C = addr(0xc3);
const D = addr(0xd4);
const E = addr(0xe5);
const OLD = addr(0x01d);

/** A list chain (`allowedTargets`) with a list set here. */
function dashboard(): TargetsView {
  return {
    source: 'dashboard',
    rules: false,
    list: [
      { address: A, label: 'Across' },
      { address: B, label: null }
    ],
    deploy: [A],
    change: { operator: 'ops@miden.team', at: 1 }
  };
}

/** A list chain with the list of the deploy config. */
function listDeploy(): TargetsView {
  return { source: 'deploy', rules: false, list: [{ address: A, label: null }], deploy: [A], change: null };
}

/** A rules chain with the deploy config in effect: every contract is allowed. */
function rulesDeploy(): TargetsView {
  return {
    source: 'deploy',
    rules: true,
    list: [A, B, C, D, E].map(address => ({ address, label: null })),
    deploy: [A, B, C, D, E],
    change: null
  };
}

/** A rules chain with a list set here: B and D are off, and OLD is an address that no rule names now. */
function rulesDashboard(): TargetsView {
  return {
    source: 'dashboard',
    rules: true,
    list: [
      { address: A, label: 'Agglayer bridge' },
      { address: C, label: 'Circle token messenger' },
      { address: E, label: 'The Compact' },
      { address: OLD, label: 'Old bridge' }
    ],
    deploy: [A, B, C, D, E],
    change: { operator: 'ops@miden.team', at: 1 }
  };
}

function apply(draft: Draft, ...events: DraftEvent[]): Draft {
  return events.reduce(reduceDraft, draft);
}

function check(draft: Draft, view: TargetsView) {
  return checkDraft(draft, { canReset: view.source === 'dashboard', chainName: 'Base' });
}

function rowAt(draft: Draft, index: number) {
  const found = draft.rows[index];
  if (found === undefined) throw new Error(`The draft has no row ${index}.`);
  return found;
}

describe('a list chain', () => {
  test('a list draft holds the list in effect', () => {
    const draft = initialDraft(dashboard());
    expect(draft.rules).toBe(false);
    expect(draft.rows.map(row => [row.address, row.label])).toEqual([
      [A, 'Across'],
      [B, '']
    ]);
    expect(draftChanged(draft)).toBe(false);
    expect(draft.base).toBe(targetsKey(dashboard()));
    expect(initialDraft({ ...listDeploy(), list: [], deploy: [] }).rows.length).toBe(0);
  });

  test('the address of a row of the list in effect does not change; a new row takes what the operator types', () => {
    let draft = apply(initialDraft(dashboard()), { type: 'address', key: 1, value: C });
    expect(rowAt(draft, 0).address).toBe(A);
    draft = apply(
      draft,
      { type: 'add' },
      { type: 'address', key: 3, value: ` ${C.toUpperCase().replace('0X', '0x')} ` }
    );
    expect(rowAt(draft, 2).origin).toBe(null);
    expect(draftChanged(draft)).toBe(true);
    const checked = checkDraft(draft, { canReset: true });
    expect(checked.problems).toBe(0);
    expect(checked.targets?.[2]).toEqual({ address: C, label: null });
  });

  test('remove keeps a row of the list (undo is possible) and drops a new row', () => {
    let draft = apply(
      initialDraft(dashboard()),
      { type: 'remove', key: 2 },
      { type: 'add' },
      { type: 'remove', key: 3 }
    );
    expect(draft.rows.length).toBe(2);
    expect(rowAt(draft, 1).removed).toBe(true);
    expect(checkDraft(draft, { canReset: true }).targets).toEqual([{ address: A, label: 'Across' }]);
    draft = apply(draft, { type: 'restore', key: 2 });
    expect(draftChanged(draft)).toBe(false);
  });

  test('a list draft ignores the events of a rules draft', () => {
    const draft = initialDraft(dashboard());
    expect(rowAt(apply(draft, { type: 'off', key: 1 }), 0).removed).toBe(false);
    expect(apply(draft, { type: 'on', key: 1 })).toBe(draft);
  });

  test('checkDraft refuses each problem by its row, in plain words', () => {
    const draft = apply(
      initialDraft(dashboard()),
      { type: 'add' },
      { type: 'address', key: 3, value: '' },
      { type: 'add' },
      { type: 'address', key: 4, value: 'a1b2' },
      { type: 'add' },
      { type: 'address', key: 5, value: '0x1234' },
      { type: 'add' },
      { type: 'address', key: 6, value: `0x${'g'.repeat(40)}` },
      { type: 'add' },
      { type: 'address', key: 7, value: addr(0) },
      { type: 'add' },
      { type: 'address', key: 8, value: A.toUpperCase().replace('0X', '0x') },
      { type: 'label', key: 1, value: 'x'.repeat(41) },
      { type: 'label', key: 2, value: 'Spoke​Pool' }
    );
    const checked = checkDraft(draft, { canReset: true });
    expect(checked.targets).toBe(null);
    expect(checked.rows.get(3)?.address ?? '').toMatch(/Enter the address/);
    expect(checked.rows.get(4)?.address ?? '').toMatch(/starts with 0x/);
    expect(checked.rows.get(5)?.address ?? '').toMatch(/40 hex characters after 0x\. This one has 4/);
    expect(checked.rows.get(6)?.address ?? '').toMatch(/0 to 9 and a to f/);
    expect(checked.rows.get(7)?.address ?? '').toMatch(/zero address/);
    expect(checked.rows.get(8)?.address ?? '').toMatch(/already in the list/);
    expect(checked.rows.get(1)?.label ?? '').toMatch(/40 characters or fewer\. This label has 41/);
    expect(checked.rows.get(2)?.label ?? '').toMatch(/invisible characters/);
    expect(checked.problems).toBe(8);
    for (const problem of checked.rows.values()) {
      for (const text of [problem.address, problem.label]) expect(text === null || !text.includes('!')).toBe(true);
    }
  });

  test('a label of exactly 40 characters and spaces around it are fine; an empty label is null', () => {
    const draft = apply(initialDraft(dashboard()), { type: 'label', key: 1, value: `  ${'y'.repeat(40)}  ` });
    expect(checkDraft(draft, { canReset: true }).targets?.[0]?.label).toBe('y'.repeat(40));
    expect(normalizeLabel('   ')).toBe(null);
    expect(normalizeAddress(` ${A.toUpperCase()} `)).toBe(A);
  });

  test('the list has 1 to MAX_TARGETS rows', () => {
    const empty = apply(initialDraft(dashboard()), { type: 'remove', key: 1 }, { type: 'remove', key: 2 });
    expect(checkDraft(empty, { canReset: true }).list ?? '').toMatch(/Reset to deploy config/);
    expect(checkDraft(empty, { canReset: false }).list ?? '').toMatch(/Add at least 1/);

    let full = initialDraft({ ...listDeploy(), list: [], deploy: [] });
    for (let i = 1; i <= MAX_TARGETS + 1; i += 1) {
      full = apply(full, { type: 'add' }, { type: 'address', key: i, value: addr(i) });
    }
    const checked = checkDraft(full, { canReset: false });
    expect(checked.count).toBe(MAX_TARGETS + 1);
    expect(checked.list ?? '').toMatch(/32 contracts at most\. Remove 1/);
    full = apply(full, { type: 'remove', key: MAX_TARGETS + 1 });
    expect(checkDraft(full, { canReset: false }).targets?.length).toBe(MAX_TARGETS);
  });

  test('attempt marks the draft once', () => {
    const draft = initialDraft(dashboard());
    const tried = reduceDraft(draft, { type: 'attempt' });
    expect(tried.attempted).toBe(true);
    expect(reduceDraft(tried, { type: 'attempt' })).toBe(tried);
  });

  test('a list chain always sends the list, also when it equals the deploy config', () => {
    const view = dashboard();
    const draft = apply(initialDraft(view), { type: 'remove', key: 2 }, { type: 'label', key: 1, value: '' });
    const checked = check(draft, view);
    expect(checked.targets).toEqual([{ address: A, label: null }]);
    expect(saveRequest(draft, view, checked.targets ?? [])).toEqual([{ address: A, label: null }]);
  });

  test('compareTargets counts by address; a re-added address is not a change', () => {
    const before = [
      { address: A, label: 'Across' },
      { address: B, label: null }
    ];
    const after = [
      { address: B, label: 'Bridge' },
      { address: C, label: null }
    ];
    expect(compareTargets(before, after)).toEqual({ added: [C], removed: [A], relabelled: [B] });
    expect(compareTargets(before, before)).toEqual({ added: [], removed: [], relabelled: [] });
  });

  test('changeSummary of a list chain: counts, and a warning when a target goes', () => {
    const next = [
      { address: B, label: 'Bridge' },
      { address: C, label: null }
    ];
    const summary = changeSummary(dashboard(), next, 'Polygon');
    expect(summary.text).toBe('Add 1, remove 1, change 1 label.');
    expect(summary.warning).toBe('Deposits through the removed contract on Polygon stop at once.');
    expect(summary.removed).toBe(1);

    const addOnly = changeSummary(dashboard(), [...dashboard().list, { address: C, label: null }], 'Polygon');
    expect(addOnly.text).toBe('Add 1.');
    expect(addOnly.warning).toBe(null);

    const fromDeploy = changeSummary(listDeploy(), [{ address: B, label: null }], 'Polygon');
    expect(fromDeploy.text).toBe('Add 1, remove 1.');
    for (const text of [summary.text, addOnly.text, fromDeploy.text]) expect(text).not.toMatch(/any contract/i);
  });

  test('changeSummary of a reset on a list chain says what the deploy config gives and what goes', () => {
    const reset = changeSummary(dashboard(), 'reset', 'Polygon');
    expect(reset.text).toBe('Reset to the deploy config: remove 1.');
    expect(reset.warning ?? '').toMatch(/removed contract on Polygon stop at once\. The labels set here are removed\./);

    const same = changeSummary({ ...dashboard(), list: [{ address: A, label: null }] }, 'reset', 'Polygon');
    expect(same.text).toMatch(/same contracts stay allowed/);
    expect(same.warning).toBe(null);
  });
});

describe('a rules chain', () => {
  test('a rules draft has one row for each deploy contract in deploy order, then the stale addresses', () => {
    const draft = initialDraft(rulesDashboard());
    expect(draft.rules).toBe(true);
    expect(draft.rows.map(row => [row.address, row.label, row.removed, row.stale])).toEqual([
      [A, 'Agglayer bridge', false, false],
      [B, '', true, false],
      [C, 'Circle token messenger', false, false],
      [D, '', true, false],
      [E, 'The Compact', false, false],
      [OLD, 'Old bridge', true, true]
    ]);
    expect(allowedCount(draft)).toBe(3);
    expect(draftChanged(draft)).toBe(false);
    expect(effectiveList(rulesDashboard()).map(entry => entry.address)).toEqual([A, C, E]);
    expect(staleEntries(rulesDashboard()).map(entry => entry.address)).toEqual([OLD]);
    expect(staleEntries(dashboard())).toEqual([]);

    const fresh = initialDraft(rulesDeploy());
    expect(allowedCount(fresh)).toBe(5);
    expect(fresh.rows.every(row => row.origin !== null && !row.removed && !row.stale)).toBe(true);
  });

  test('a rules draft has no free address: add, address, remove and restore do nothing', () => {
    const draft = initialDraft(rulesDashboard());
    expect(apply(draft, { type: 'add' })).toBe(draft);
    expect(rowAt(apply(draft, { type: 'address', key: 2, value: C }), 1).address).toBe(B);
    expect(rowAt(apply(draft, { type: 'remove', key: 1 }), 0).removed).toBe(false);
    expect(rowAt(apply(draft, { type: 'restore', key: 2 }), 1).removed).toBe(true);
  });

  test('turn off and turn on change the draft; turning back gives no change', () => {
    const start = initialDraft(rulesDashboard());
    const off = apply(start, { type: 'off', key: 1 });
    expect(rowAt(off, 0).removed).toBe(true);
    expect(draftChanged(off)).toBe(true);
    expect(draftChanged(apply(off, { type: 'on', key: 1 }))).toBe(false);

    const on = apply(start, { type: 'on', key: 2 });
    expect(rowAt(on, 1).removed).toBe(false);
    expect(draftChanged(on)).toBe(true);
    // The label of a contract that is turned off stays in the draft, so Turn on gives it back.
    const relabel = apply(
      start,
      { type: 'label', key: 3, value: 'CCTP' },
      { type: 'off', key: 3 },
      { type: 'on', key: 3 }
    );
    expect(rowAt(relabel, 2).label).toBe('CCTP');
  });

  test('the draft refuses to turn off the last allowed contract, and says to pause the chain', () => {
    const draft = apply(initialDraft(rulesDashboard()), { type: 'off', key: 1 }, { type: 'off', key: 3 });
    expect(allowedCount(draft)).toBe(1);
    const refused = apply(draft, { type: 'off', key: 5 });
    expect(rowAt(refused, 4).removed).toBe(false);
    expect(refused.refused).toBe(5);
    expect(allowedCount(refused)).toBe(1);
    expect(lastContractText('Base')).toBe(
      'This is the last allowed contract. To stop every call on Base, pause the chain.'
    );
    // The next event clears the refusal.
    expect(apply(refused, { type: 'label', key: 5, value: 'x' }).refused).toBe(null);
    expect(apply(refused, { type: 'on', key: 2 }).refused).toBe(null);
    // A stale row and an off row cannot be turned off; a stale row cannot be turned on.
    expect(apply(draft, { type: 'off', key: 6 }).refused).toBe(null);
    expect(rowAt(apply(draft, { type: 'on', key: 6 }), 5).removed).toBe(true);
    expect(rowAt(apply(draft, { type: 'label', key: 6, value: 'x' }), 5).label).toBe('Old bridge');
  });

  test('a stale address is not a change, and the check leaves it out of the list', () => {
    const view = rulesDashboard();
    const draft = apply(initialDraft(view), { type: 'on', key: 2 });
    const checked = check(draft, view);
    expect(checked.targets?.map(entry => entry.address)).toEqual([A, B, C, E]);
    expect(checked.count).toBe(4);
  });

  test('the check of a rules draft: labels, and at least one contract', () => {
    const view = rulesDashboard();
    const bad = apply(initialDraft(view), { type: 'label', key: 1, value: 'x'.repeat(41) });
    const checked = check(bad, view);
    expect(checked.targets).toBe(null);
    expect(checked.rows.get(1)?.label ?? '').toMatch(/40 characters or fewer/);
    expect(checked.rows.get(1)?.address).toBe(null);

    // A stored list that holds only addresses that no rule names allows nothing.
    const allStale = { ...view, list: [{ address: OLD, label: null }] };
    const empty = check(initialDraft(allStale), allStale);
    expect(empty.count).toBe(0);
    expect(empty.list ?? '').toMatch(/Allow at least 1 contract\. To stop every call on Base, pause the chain\./);

    const noRule = { ...view, deploy: [], list: [{ address: OLD, label: null }] };
    expect(check(initialDraft(noRule), noRule).list ?? '').toMatch(/no call rule for this chain/);
  });

  test('saveRequest: all contracts on with no label is a reset when the list was set here, else the list', () => {
    const view = rulesDashboard();
    const allOn = apply(
      initialDraft(view),
      { type: 'on', key: 2 },
      { type: 'on', key: 4 },
      { type: 'label', key: 1, value: '' },
      { type: 'label', key: 3, value: ' ' },
      { type: 'label', key: 5, value: '' }
    );
    const checked = check(allOn, view);
    expect(saveRequest(allOn, view, checked.targets ?? [])).toBe('reset');

    // One label stays: Save sends the full list.
    const labelled = apply(allOn, { type: 'label', key: 1, value: 'Agglayer bridge' });
    const list = saveRequest(labelled, view, check(labelled, view).targets ?? []);
    expect(Array.isArray(list)).toBe(true);
    expect(list.length).toBe(5);

    // One contract stays off: Save sends the list of 4.
    const oneOff = apply(allOn, { type: 'off', key: 4 });
    const partial = saveRequest(oneOff, view, check(oneOff, view).targets ?? []);
    expect(Array.isArray(partial)).toBe(true);
    expect(partial.length).toBe(4);

    // The deploy config is in effect: the list is sent (a change is only possible with a label or an off contract).
    const fromDeploy = rulesDeploy();
    const draft = apply(initialDraft(fromDeploy), { type: 'off', key: 2 });
    expect(Array.isArray(saveRequest(draft, fromDeploy, check(draft, fromDeploy).targets ?? []))).toBe(true);
    expect(draftChanged(initialDraft(fromDeploy))).toBe(false);
  });

  test('changeSummary of a rules chain: turn on, turn off, labels, and the stale address', () => {
    const view = rulesDashboard();
    const next = [
      { address: A, label: 'Agglayer' },
      { address: B, label: null },
      { address: E, label: 'The Compact' }
    ];
    const summary = changeSummary(view, next, 'Base');
    expect(summary.text).toBe(
      'Turn on 1, turn off 1, change 1 label. The change also removes 1 contract that no rule names now.'
    );
    expect(summary.warning).toBe('Deposits through the contract that you turn off on Base stop at once.');
    expect(summary.removed).toBe(1);

    const threeLeft = [A, B, C].map(address => ({ address, label: null }));
    const twoOff = changeSummary(rulesDeploy(), threeLeft, 'Base');
    expect(twoOff.text).toBe('Turn off 2.');
    expect(twoOff.warning).toBe('Deposits through the 2 contracts that you turn off on Base stop at once.');

    const onOnly = changeSummary(
      rulesDeploy(),
      [...rulesDeploy().list.slice(0, 4), { address: E, label: 'x' }],
      'Base'
    );
    expect(onOnly.text).toBe('Change 1 label.');
    expect(onOnly.warning).toBe(null);
  });

  test('changeSummary of a reset on a rules chain names the reset and the labels that go', () => {
    const reset = changeSummary(rulesDashboard(), 'reset', 'Base');
    expect(reset.text).toBe(
      'Reset to deploy config: turn on 2. Every contract of the call rules is allowed. ' +
        'The change also removes 1 contract that no rule names now.'
    );
    expect(reset.warning).toBe('The labels set here are removed.');
    expect(reset.removed).toBe(0);

    const same = changeSummary({ ...rulesDeploy(), source: 'dashboard' }, 'reset', 'Base');
    expect(same.text).toBe('Reset to deploy config. The same contracts stay allowed.');
    expect(same.warning).toBe(null);

    const noRule = changeSummary({ ...rulesDashboard(), deploy: [] }, 'reset', 'Base');
    expect(noRule.text).toMatch(/^Reset to deploy config\. The deploy config has no call rule/);
  });

  test('targetsKey changes with the rules and the deploy targets', () => {
    const view = rulesDeploy();
    expect(targetsKey(view)).not.toBe(targetsKey({ ...view, rules: false }));
    expect(targetsKey(view)).not.toBe(targetsKey({ ...view, deploy: [A, B, C, D] }));
  });
});
