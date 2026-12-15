// node --test services/evm-relay/test-ui/
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  MAX_TARGETS,
  changeSummary,
  checkDraft,
  compareTargets,
  draftChanged,
  initialDraft,
  normalizeAddress,
  normalizeLabel,
  reduceDraft,
  targetsKey
} from '../admin-ui/admin/targets-model.js';

const addr = (/** @type {number} */ n) => `0x${n.toString(16).padStart(40, '0')}`;
const A = addr(0xa1);
const B = addr(0xb2);
const C = addr(0xc3);

/** @returns {import('../admin-ui/admin/targets-model.js').TargetsView} */
function dashboard() {
  return {
    source: 'dashboard',
    list: [
      { address: A, label: 'Across' },
      { address: B, label: null }
    ],
    deploy: [A],
    change: { operator: 'ops@miden.team', at: 1 }
  };
}

/** @returns {import('../admin-ui/admin/targets-model.js').TargetsView} */
function any() {
  return { source: 'deploy', list: null, deploy: null, change: null };
}

/**
 * @param {import('../admin-ui/admin/targets-model.js').Draft} draft
 * @param {...import('../admin-ui/admin/targets-model.js').DraftEvent} events
 */
function apply(draft, ...events) {
  return events.reduce(reduceDraft, draft);
}

test('a new draft holds the list in effect; "any" gives no row', () => {
  const draft = initialDraft(dashboard());
  assert.deepEqual(
    draft.rows.map(row => [row.address, row.label]),
    [
      [A, 'Across'],
      [B, '']
    ]
  );
  assert.equal(draftChanged(draft), false);
  assert.equal(initialDraft(any()).rows.length, 0);
  assert.equal(draft.base, targetsKey(dashboard()));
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

  let full = initialDraft(any());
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

test('changeSummary: counts, and a warning when a target goes', () => {
  const next = [
    { address: B, label: 'Bridge' },
    { address: C, label: null }
  ];
  const summary = changeSummary(dashboard(), next, 'Base');
  assert.equal(summary.text, 'Add 1, remove 1, change 1 label.');
  assert.equal(summary.warning, 'Deposits through the removed contract on Base stop at once.');
  assert.equal(summary.removed, 1);

  const addOnly = changeSummary(dashboard(), [...(dashboard().list ?? []), { address: C, label: null }], 'Base');
  assert.equal(addOnly.text, 'Add 1.');
  assert.equal(addOnly.warning, null);

  const fromAny = changeSummary(any(), [{ address: A, label: null }], 'Polygon');
  assert.match(fromAny.text, /Allow only 1 contract\. Now any contract is allowed/);
  assert.match(fromAny.warning ?? '', /every other contract on Polygon stop at once/);
});

test('changeSummary of a reset says what the deploy config gives and what goes', () => {
  const reset = changeSummary(dashboard(), 'reset', 'Base');
  assert.equal(reset.text, 'Reset to the deploy config: remove 1.');
  assert.match(reset.warning ?? '', /removed contract on Base stop at once\. The labels set here are removed\./);

  const toAny = changeSummary({ ...dashboard(), deploy: null }, 'reset', 'Base');
  assert.equal(toAny.text, 'Reset to the deploy config: any contract is allowed.');
  assert.equal(toAny.removed, 0);

  const same = changeSummary({ ...dashboard(), list: [{ address: A, label: null }] }, 'reset', 'Base');
  assert.match(same.text, /same contracts stay allowed/);
  assert.equal(same.warning, null);
});
