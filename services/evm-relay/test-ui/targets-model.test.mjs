// node --test services/evm-relay/test-ui/
import assert from 'node:assert/strict';
import { test } from 'node:test';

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
} from '../admin-ui/admin/targets-model.js';

/** @typedef {import('../admin-ui/admin/targets-model.js').TargetsView} TargetsView */
/** @typedef {import('../admin-ui/admin/targets-model.js').Draft} Draft */
/** @typedef {import('../admin-ui/admin/targets-model.js').DraftEvent} DraftEvent */

const addr = (/** @type {number} */ n) => `0x${n.toString(16).padStart(40, '0')}`;
const A = addr(0xa1);
const B = addr(0xb2);
const C = addr(0xc3);
const D = addr(0xd4);
const E = addr(0xe5);
const OLD = addr(0x01d);

/** A list chain (`allowedTargets`) with a list set here. @returns {TargetsView} */
function dashboard() {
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

/** A list chain with the list of the deploy config. @returns {TargetsView} */
function listDeploy() {
  return { source: 'deploy', rules: false, list: [{ address: A, label: null }], deploy: [A], change: null };
}

/** A rules chain with the deploy config in effect: every contract is allowed. @returns {TargetsView} */
function rulesDeploy() {
  return {
    source: 'deploy',
    rules: true,
    list: [A, B, C, D, E].map(address => ({ address, label: null })),
    deploy: [A, B, C, D, E],
    change: null
  };
}

/** A rules chain with a list set here: B and D are off, and OLD is an address that no rule names now. */
function rulesDashboard() {
  /** @type {TargetsView} */
  const view = {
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
  return view;
}

/**
 * @param {Draft} draft
 * @param {...DraftEvent} events
 */
function apply(draft, ...events) {
  return events.reduce(reduceDraft, draft);
}

/** @param {Draft} draft @param {TargetsView} view */
function check(draft, view) {
  return checkDraft(draft, { canReset: view.source === 'dashboard', chainName: 'Base' });
}

/* ---------------------------------------------------------------------------------------------------------------- */
/* A list chain                                                                                                       */
/* ---------------------------------------------------------------------------------------------------------------- */

test('a list draft holds the list in effect', () => {
  const draft = initialDraft(dashboard());
  assert.equal(draft.rules, false);
  assert.deepEqual(
    draft.rows.map(row => [row.address, row.label]),
    [
      [A, 'Across'],
      [B, '']
    ]
  );
  assert.equal(draftChanged(draft), false);
  assert.equal(draft.base, targetsKey(dashboard()));
  assert.equal(initialDraft({ ...listDeploy(), list: [], deploy: [] }).rows.length, 0);
});

test('the address of a row of the list in effect does not change; a new row takes what the operator types', () => {
  let draft = apply(initialDraft(dashboard()), { type: 'address', key: 1, value: C });
  assert.equal(draft.rows[0].address, A);
  draft = apply(draft, { type: 'add' }, { type: 'address', key: 3, value: ` ${C.toUpperCase().replace('0X', '0x')} ` });
  assert.equal(draft.rows[2].origin, null);
  assert.equal(draftChanged(draft), true);
  const checked = checkDraft(draft, { canReset: true });
  assert.equal(checked.problems, 0);
  assert.deepEqual(checked.targets?.[2], { address: C, label: null });
});

test('remove keeps a row of the list (undo is possible) and drops a new row', () => {
  let draft = apply(initialDraft(dashboard()), { type: 'remove', key: 2 }, { type: 'add' }, { type: 'remove', key: 3 });
  assert.equal(draft.rows.length, 2);
  assert.equal(draft.rows[1].removed, true);
  assert.deepEqual(checkDraft(draft, { canReset: true }).targets, [{ address: A, label: 'Across' }]);
  draft = apply(draft, { type: 'restore', key: 2 });
  assert.equal(draftChanged(draft), false);
});

test('a list draft ignores the events of a rules draft', () => {
  const draft = initialDraft(dashboard());
  assert.equal(apply(draft, { type: 'off', key: 1 }).rows[0].removed, false);
  assert.equal(apply(draft, { type: 'on', key: 1 }), draft);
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
  assert.equal(checked.targets, null);
  assert.match(checked.rows.get(3)?.address ?? '', /Enter the address/);
  assert.match(checked.rows.get(4)?.address ?? '', /starts with 0x/);
  assert.match(checked.rows.get(5)?.address ?? '', /40 hex characters after 0x\. This one has 4/);
  assert.match(checked.rows.get(6)?.address ?? '', /0 to 9 and a to f/);
  assert.match(checked.rows.get(7)?.address ?? '', /zero address/);
  assert.match(checked.rows.get(8)?.address ?? '', /already in the list/);
  assert.match(checked.rows.get(1)?.label ?? '', /40 characters or fewer\. This label has 41/);
  assert.match(checked.rows.get(2)?.label ?? '', /invisible characters/);
  assert.equal(checked.problems, 8);
  for (const problem of checked.rows.values()) {
    for (const text of [problem.address, problem.label]) assert.ok(text === null || !text.includes('!'));
  }
});

test('a label of exactly 40 characters and spaces around it are fine; an empty label is null', () => {
  const draft = apply(initialDraft(dashboard()), { type: 'label', key: 1, value: `  ${'y'.repeat(40)}  ` });
  assert.equal(checkDraft(draft, { canReset: true }).targets?.[0].label, 'y'.repeat(40));
  assert.equal(normalizeLabel('   '), null);
  assert.equal(normalizeAddress(` ${A.toUpperCase()} `), A);
});

test('the list has 1 to MAX_TARGETS rows', () => {
  const empty = apply(initialDraft(dashboard()), { type: 'remove', key: 1 }, { type: 'remove', key: 2 });
  assert.match(checkDraft(empty, { canReset: true }).list ?? '', /Reset to deploy config/);
  assert.match(checkDraft(empty, { canReset: false }).list ?? '', /Add at least 1/);

  let full = initialDraft({ ...listDeploy(), list: [], deploy: [] });
  for (let i = 1; i <= MAX_TARGETS + 1; i += 1) {
    full = apply(full, { type: 'add' }, { type: 'address', key: i, value: addr(i) });
  }
  const checked = checkDraft(full, { canReset: false });
  assert.equal(checked.count, MAX_TARGETS + 1);
  assert.match(checked.list ?? '', /32 contracts at most\. Remove 1/);
  full = apply(full, { type: 'remove', key: MAX_TARGETS + 1 });
  assert.equal(checkDraft(full, { canReset: false }).targets?.length, MAX_TARGETS);
});

test('attempt marks the draft once', () => {
  const draft = initialDraft(dashboard());
  const tried = reduceDraft(draft, { type: 'attempt' });
  assert.equal(tried.attempted, true);
  assert.equal(reduceDraft(tried, { type: 'attempt' }), tried);
});

test('a list chain always sends the list, also when it equals the deploy config', () => {
  const view = dashboard();
  const draft = apply(initialDraft(view), { type: 'remove', key: 2 }, { type: 'label', key: 1, value: '' });
  const checked = check(draft, view);
  assert.deepEqual(checked.targets, [{ address: A, label: null }]);
  assert.deepEqual(saveRequest(draft, view, checked.targets ?? []), [{ address: A, label: null }]);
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
  assert.deepEqual(compareTargets(before, after), { added: [C], removed: [A], relabelled: [B] });
  assert.deepEqual(compareTargets(before, before), { added: [], removed: [], relabelled: [] });
});

test('changeSummary of a list chain: counts, and a warning when a target goes', () => {
  const next = [
    { address: B, label: 'Bridge' },
    { address: C, label: null }
  ];
  const summary = changeSummary(dashboard(), next, 'Polygon');
  assert.equal(summary.text, 'Add 1, remove 1, change 1 label.');
  assert.equal(summary.warning, 'Deposits through the removed contract on Polygon stop at once.');
  assert.equal(summary.removed, 1);

  const addOnly = changeSummary(dashboard(), [...dashboard().list, { address: C, label: null }], 'Polygon');
  assert.equal(addOnly.text, 'Add 1.');
  assert.equal(addOnly.warning, null);

  const fromDeploy = changeSummary(listDeploy(), [{ address: B, label: null }], 'Polygon');
  assert.equal(fromDeploy.text, 'Add 1, remove 1.');
  for (const text of [summary.text, addOnly.text, fromDeploy.text]) assert.doesNotMatch(text, /any contract/i);
});

test('changeSummary of a reset on a list chain says what the deploy config gives and what goes', () => {
  const reset = changeSummary(dashboard(), 'reset', 'Polygon');
  assert.equal(reset.text, 'Reset to the deploy config: remove 1.');
  assert.match(reset.warning ?? '', /removed contract on Polygon stop at once\. The labels set here are removed\./);

  const same = changeSummary({ ...dashboard(), list: [{ address: A, label: null }] }, 'reset', 'Polygon');
  assert.match(same.text, /same contracts stay allowed/);
  assert.equal(same.warning, null);
});

/* ---------------------------------------------------------------------------------------------------------------- */
/* A rules chain                                                                                                      */
/* ---------------------------------------------------------------------------------------------------------------- */

test('a rules draft has one row for each deploy contract in deploy order, then the stale addresses', () => {
  const draft = initialDraft(rulesDashboard());
  assert.equal(draft.rules, true);
  assert.deepEqual(
    draft.rows.map(row => [row.address, row.label, row.removed, row.stale]),
    [
      [A, 'Agglayer bridge', false, false],
      [B, '', true, false],
      [C, 'Circle token messenger', false, false],
      [D, '', true, false],
      [E, 'The Compact', false, false],
      [OLD, 'Old bridge', true, true]
    ]
  );
  assert.equal(allowedCount(draft), 3);
  assert.equal(draftChanged(draft), false);
  assert.deepEqual(
    effectiveList(rulesDashboard()).map(entry => entry.address),
    [A, C, E]
  );
  assert.deepEqual(
    staleEntries(rulesDashboard()).map(entry => entry.address),
    [OLD]
  );
  assert.deepEqual(staleEntries(dashboard()), []);

  const fresh = initialDraft(rulesDeploy());
  assert.equal(allowedCount(fresh), 5);
  assert.ok(fresh.rows.every(row => row.origin !== null && !row.removed && !row.stale));
});

test('a rules draft has no free address: add, address, remove and restore do nothing', () => {
  const draft = initialDraft(rulesDashboard());
  assert.equal(apply(draft, { type: 'add' }), draft);
  assert.equal(apply(draft, { type: 'address', key: 2, value: C }).rows[1].address, B);
  assert.equal(apply(draft, { type: 'remove', key: 1 }).rows[0].removed, false);
  assert.equal(apply(draft, { type: 'restore', key: 2 }).rows[1].removed, true);
});

test('turn off and turn on change the draft; turning back gives no change', () => {
  const start = initialDraft(rulesDashboard());
  const off = apply(start, { type: 'off', key: 1 });
  assert.equal(off.rows[0].removed, true);
  assert.equal(draftChanged(off), true);
  assert.equal(draftChanged(apply(off, { type: 'on', key: 1 })), false);

  const on = apply(start, { type: 'on', key: 2 });
  assert.equal(on.rows[1].removed, false);
  assert.equal(draftChanged(on), true);
  // The label of a contract that is turned off stays in the draft, so Turn on gives it back.
  const relabel = apply(
    start,
    { type: 'label', key: 3, value: 'CCTP' },
    { type: 'off', key: 3 },
    { type: 'on', key: 3 }
  );
  assert.equal(relabel.rows[2].label, 'CCTP');
});

test('the draft refuses to turn off the last allowed contract, and says to pause the chain', () => {
  const draft = apply(initialDraft(rulesDashboard()), { type: 'off', key: 1 }, { type: 'off', key: 3 });
  assert.equal(allowedCount(draft), 1);
  const refused = apply(draft, { type: 'off', key: 5 });
  assert.equal(refused.rows[4].removed, false);
  assert.equal(refused.refused, 5);
  assert.equal(allowedCount(refused), 1);
  assert.equal(
    lastContractText('Base'),
    'This is the last allowed contract. To stop every call on Base, pause the chain.'
  );
  // The next event clears the refusal.
  assert.equal(apply(refused, { type: 'label', key: 5, value: 'x' }).refused, null);
  assert.equal(apply(refused, { type: 'on', key: 2 }).refused, null);
  // A stale row and an off row cannot be turned off; a stale row cannot be turned on.
  assert.equal(apply(draft, { type: 'off', key: 6 }).refused, null);
  assert.equal(apply(draft, { type: 'on', key: 6 }).rows[5].removed, true);
  assert.equal(apply(draft, { type: 'label', key: 6, value: 'x' }).rows[5].label, 'Old bridge');
});

test('a stale address is not a change, and the check leaves it out of the list', () => {
  const view = rulesDashboard();
  const draft = apply(initialDraft(view), { type: 'on', key: 2 });
  const checked = check(draft, view);
  assert.deepEqual(
    checked.targets?.map(entry => entry.address),
    [A, B, C, E]
  );
  assert.equal(checked.count, 4);
});

test('the check of a rules draft: labels, and at least one contract', () => {
  const view = rulesDashboard();
  const bad = apply(initialDraft(view), { type: 'label', key: 1, value: 'x'.repeat(41) });
  const checked = check(bad, view);
  assert.equal(checked.targets, null);
  assert.match(checked.rows.get(1)?.label ?? '', /40 characters or fewer/);
  assert.equal(checked.rows.get(1)?.address, null);

  // A stored list that holds only addresses that no rule names allows nothing.
  const allStale = { ...view, list: [{ address: OLD, label: null }] };
  const empty = check(initialDraft(allStale), allStale);
  assert.equal(empty.count, 0);
  assert.match(empty.list ?? '', /Allow at least 1 contract\. To stop every call on Base, pause the chain\./);

  const noRule = { ...view, deploy: [], list: [{ address: OLD, label: null }] };
  assert.match(check(initialDraft(noRule), noRule).list ?? '', /no call rule for this chain/);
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
  assert.equal(saveRequest(allOn, view, checked.targets ?? []), 'reset');

  // One label stays: Save sends the full list.
  const labelled = apply(allOn, { type: 'label', key: 1, value: 'Agglayer bridge' });
  const list = saveRequest(labelled, view, check(labelled, view).targets ?? []);
  assert.ok(Array.isArray(list));
  assert.equal(list.length, 5);

  // One contract stays off: Save sends the list of 4.
  const oneOff = apply(allOn, { type: 'off', key: 4 });
  const partial = saveRequest(oneOff, view, check(oneOff, view).targets ?? []);
  assert.ok(Array.isArray(partial));
  assert.equal(partial.length, 4);

  // The deploy config is in effect: the list is sent (a change is only possible with a label or an off contract).
  const fromDeploy = rulesDeploy();
  const draft = apply(initialDraft(fromDeploy), { type: 'off', key: 2 });
  assert.ok(Array.isArray(saveRequest(draft, fromDeploy, check(draft, fromDeploy).targets ?? [])));
  assert.equal(draftChanged(initialDraft(fromDeploy)), false);
});

test('changeSummary of a rules chain: turn on, turn off, labels, and the stale address', () => {
  const view = rulesDashboard();
  const next = [
    { address: A, label: 'Agglayer' },
    { address: B, label: null },
    { address: E, label: 'The Compact' }
  ];
  const summary = changeSummary(view, next, 'Base');
  assert.equal(
    summary.text,
    'Turn on 1, turn off 1, change 1 label. The change also removes 1 contract that no rule names now.'
  );
  assert.equal(summary.warning, 'Deposits through the contract that you turn off on Base stop at once.');
  assert.equal(summary.removed, 1);

  const threeLeft = [A, B, C].map(address => ({ address, label: null }));
  const twoOff = changeSummary(rulesDeploy(), threeLeft, 'Base');
  assert.equal(twoOff.text, 'Turn off 2.');
  assert.equal(twoOff.warning, 'Deposits through the 2 contracts that you turn off on Base stop at once.');

  const onOnly = changeSummary(rulesDeploy(), [...rulesDeploy().list.slice(0, 4), { address: E, label: 'x' }], 'Base');
  assert.equal(onOnly.text, 'Change 1 label.');
  assert.equal(onOnly.warning, null);
});

test('changeSummary of a reset on a rules chain names the reset and the labels that go', () => {
  const reset = changeSummary(rulesDashboard(), 'reset', 'Base');
  assert.equal(
    reset.text,
    'Reset to deploy config: turn on 2. Every contract of the call rules is allowed. ' +
      'The change also removes 1 contract that no rule names now.'
  );
  assert.equal(reset.warning, 'The labels set here are removed.');
  assert.equal(reset.removed, 0);

  const same = changeSummary({ ...rulesDeploy(), source: 'dashboard' }, 'reset', 'Base');
  assert.equal(same.text, 'Reset to deploy config. The same contracts stay allowed.');
  assert.equal(same.warning, null);

  const noRule = changeSummary({ ...rulesDashboard(), deploy: [] }, 'reset', 'Base');
  assert.match(noRule.text, /^Reset to deploy config\. The deploy config has no call rule/);
});

test('targetsKey changes with the rules and the deploy targets', () => {
  const view = rulesDeploy();
  assert.notEqual(targetsKey(view), targetsKey({ ...view, rules: false }));
  assert.notEqual(targetsKey(view), targetsKey({ ...view, deploy: [A, B, C, D] }));
});
