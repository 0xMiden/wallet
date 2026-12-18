// The view of the targets sheet: the row states, the list head, the review of a change and the footer.
// Run: yarn admin:test.
import { describe, expect, test } from '@jest/globals';

import type { TargetsView } from '../../../lib/api';
import { ApiError, SESSION_TEXT } from '../../../lib/errors';
import { MAX_TARGETS, checkDraft, initialDraft, reduceDraft, saveRequest } from '../targets-model';
import type { Draft, DraftEvent } from '../targets-model';
import {
  MOVED_TEXT,
  NO_CHANGE_TEXT,
  SAVED_TEXT,
  deployView,
  diffBadge,
  diffItems,
  draftMoved,
  firstProblem,
  focusAfterRowAction,
  footerView,
  labelChangeText,
  listView,
  problemsText,
  rowView,
  subtitleText,
  syncDraft
} from '../targets-view';
import type { FooterInput } from '../targets-view';

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const A = addr(0xa1);
const B = addr(0xb2);
const C = addr(0xc3);
const D = addr(0xd4);
const E = addr(0xe5);
const OLD = addr(0x01d);

function listChain(): TargetsView {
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

function rulesChain(): TargetsView {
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

function rulesDeploy(): TargetsView {
  return {
    source: 'deploy',
    rules: true,
    list: [A, B, C].map(address => ({ address, label: null })),
    deploy: [A, B, C],
    change: null
  };
}

function apply(draft: Draft, ...events: DraftEvent[]): Draft {
  return events.reduce(reduceDraft, draft);
}

function rowOf(draft: Draft, key: number) {
  const found = draft.rows.find(item => item.key === key);
  if (found === undefined) throw new Error(`The draft has no row ${key}.`);
  return found;
}

function viewOf(draft: Draft, view: TargetsView, key: number) {
  const checked = checkDraft(draft, { canReset: view.source === 'dashboard', chainName: 'Base' });
  return rowView(rowOf(draft, key), draft, checked.rows.get(key) ?? null, 'Base');
}

function footer(
  overrides: Partial<FooterInput> & { draft: Draft; targets: TargetsView }
): ReturnType<typeof footerView> {
  const checked = checkDraft(overrides.draft, {
    canReset: overrides.targets.source === 'dashboard',
    chainName: 'Base'
  });
  return footerView({
    mode: 'edit',
    pending: null,
    failure: null,
    checked,
    chainName: 'Base',
    showProblems: false,
    savedText: '',
    ...overrides
  });
}

describe('rows', () => {
  test('a rules chain: the state, the note and the switch of each row', () => {
    const view = rulesChain();
    const draft = apply(
      initialDraft(view),
      { type: 'off', key: 1 },
      { type: 'on', key: 2 },
      { type: 'label', key: 3, value: 'CCTP' }
    );
    expect(viewOf(draft, view, 1)).toMatchObject({
      state: 'turned-off',
      badge: { tone: 'critical', text: 'Turned off' },
      note: { text: 'Not allowed after you save.', tone: 'low' },
      allowed: false,
      hasSwitch: true,
      showLabel: false
    });
    expect(viewOf(draft, view, 2)).toMatchObject({ state: 'turned-on', badge: { text: 'Turned on' }, allowed: true });
    expect(viewOf(draft, view, 3)).toMatchObject({ state: 'relabelled', badge: { text: 'Label changed' } });
    expect(viewOf(draft, view, 4)).toMatchObject({
      state: 'off',
      badge: null,
      note: { text: 'Not allowed.', tone: 'muted' }
    });
    expect(viewOf(draft, view, 5)).toMatchObject({ state: 'kept', badge: null, note: null, showLabel: true });
    expect(viewOf(draft, view, 6)).toMatchObject({
      state: 'stale',
      badge: { text: 'No rule' },
      note: { text: 'No rule names this contract now. It has no effect.', tone: 'muted' },
      hasSwitch: false
    });
  });

  test('a rules chain: the refusal of the last contract shows on its row', () => {
    const view = rulesDeploy();
    const draft = apply(initialDraft(view), { type: 'off', key: 1 }, { type: 'off', key: 2 }, { type: 'off', key: 3 });
    expect(viewOf(draft, view, 3).refusal).toBe(
      'This is the last allowed contract. To stop every call on Base, pause the chain.'
    );
    expect(viewOf(draft, view, 2).refusal).toBe(null);
  });

  test('a list chain: new, removed and relabelled rows, and the names of the action', () => {
    const view = listChain();
    const draft = apply(
      initialDraft(view),
      { type: 'remove', key: 2 },
      { type: 'label', key: 1, value: 'Across v3' },
      { type: 'add' }
    );
    expect(viewOf(draft, view, 1)).toMatchObject({
      state: 'relabelled',
      actionText: 'Remove',
      actionLabel: `Remove 0x000000…00a1`
    });
    expect(viewOf(draft, view, 2)).toMatchObject({
      state: 'removed',
      note: { text: 'Removed. Save to stop deposits through it.', tone: 'low' },
      actionText: 'Undo',
      actionLabel: 'Keep 0x000000…00b2'
    });
    expect(viewOf(draft, view, 3)).toMatchObject({ state: 'new', needsInput: true, short: 'new contract' });
  });

  test('an address problem shows after the field was left or after a Save; a label problem at once', () => {
    const view = listChain();
    const typed = apply(initialDraft(view), { type: 'add' }, { type: 'address', key: 3, value: '0x12' });
    expect(viewOf(typed, view, 3).addressError).toBe(null);
    const left = apply(typed, { type: 'touch', key: 3, field: 'address' });
    expect(viewOf(left, view, 3).addressError).toBe('An address has 40 hex characters after 0x. This one has 2.');
    expect(viewOf(apply(typed, { type: 'attempt' }), view, 3).addressError).not.toBe(null);
    const long = apply(initialDraft(view), { type: 'label', key: 1, value: 'x'.repeat(41) });
    expect(viewOf(long, view, 1).labelError).toBe('Use 40 characters or fewer. This label has 41.');
  });

  test('firstProblem: the address field of a new row, else the label field', () => {
    const view = listChain();
    const draft = apply(
      initialDraft(view),
      { type: 'label', key: 1, value: 'x'.repeat(41) },
      { type: 'add' },
      { type: 'address', key: 3, value: A }
    );
    const checked = checkDraft(draft, { canReset: true });
    expect(firstProblem(draft, checked)).toEqual({ key: 1, field: 'label' });
    const onlyNew = apply(initialDraft(view), { type: 'add' });
    expect(firstProblem(onlyNew, checkDraft(onlyNew, { canReset: true }))).toEqual({ key: 3, field: 'address' });
    const empty = apply(initialDraft(view), { type: 'remove', key: 1 }, { type: 'remove', key: 2 });
    expect(firstProblem(empty, checkDraft(empty, { canReset: true }))).toBe(null);
  });

  test('focusAfterRowAction: the same row, the next row, or Add', () => {
    const draft = apply(initialDraft(listChain()), { type: 'add' }, { type: 'add' });
    expect(focusAfterRowAction(draft, rowOf(draft, 1))).toEqual({ field: 'action', key: 1 });
    expect(focusAfterRowAction(draft, rowOf(draft, 3))).toEqual({ field: 'address', key: 4 });
    expect(focusAfterRowAction(draft, rowOf(draft, 4))).toEqual({ field: 'add' });
    const removed = apply(draft, { type: 'remove', key: 2 });
    expect(focusAfterRowAction(removed, rowOf(removed, 2))).toEqual({ field: 'action', key: 2 });
    const twoNew = apply(initialDraft({ ...listChain(), list: [] }), { type: 'add' }, { type: 'add' });
    const withOld = apply(initialDraft(listChain()), { type: 'add' });
    expect(focusAfterRowAction(twoNew, rowOf(twoNew, 1))).toEqual({ field: 'address', key: 2 });
    expect(focusAfterRowAction(withOld, rowOf(withOld, 3))).toEqual({ field: 'add' });
  });
});

describe('the list and the deploy section', () => {
  test('the head, the count and Add of a list chain', () => {
    const draft = initialDraft(listChain());
    const view = listView(draft, checkDraft(draft, { canReset: true }), false);
    expect(view).toMatchObject({ title: 'Allowed contracts', count: `2 of ${MAX_TARGETS}`, empty: '', error: null });
    expect(view.add).toEqual({ hidden: false, disabled: false, text: 'Add a contract' });
    expect(listView(draft, checkDraft(draft, { canReset: true }), true).add.disabled).toBe(true);
  });

  test('a full list disables Add and says so', () => {
    let draft = initialDraft({ ...listChain(), list: [] });
    for (let i = 1; i <= MAX_TARGETS; i += 1) {
      draft = apply(draft, { type: 'add' }, { type: 'address', key: i, value: addr(i) });
    }
    const view = listView(draft, checkDraft(draft, { canReset: true }), false);
    expect(view.add).toEqual({ hidden: false, disabled: true, text: 'The list is full (32)' });
  });

  test('a rules chain: the count of allowed contracts; no Add', () => {
    const draft = initialDraft(rulesChain());
    const view = listView(draft, checkDraft(draft, { canReset: true }), false);
    expect(view).toMatchObject({ title: 'Contracts of the call rules', count: '3 of 5 allowed' });
    expect(view.add.hidden).toBe(true);
  });

  test('the empty sentences', () => {
    const noRule: TargetsView = { source: 'deploy', rules: true, list: [], deploy: [], change: null };
    const rulesDraft = initialDraft(noRule);
    expect(listView(rulesDraft, checkDraft(rulesDraft, { canReset: false }), false)).toMatchObject({
      count: '',
      empty: 'You cannot allow a contract here. To allow calls on this chain, add a call rule to the deploy config.'
    });
    const none = initialDraft({ ...listChain(), list: [] });
    expect(listView(none, checkDraft(none, { canReset: true }), false).empty).toBe(
      'No contract is allowed now, so no call is relayed. Add a contract to allow calls.'
    );
  });

  test('the list problem shows only after a Save', () => {
    const empty = apply(initialDraft(listChain()), { type: 'remove', key: 1 }, { type: 'remove', key: 2 });
    expect(listView(empty, checkDraft(empty, { canReset: true }), false).error).toBe(null);
    const tried = apply(empty, { type: 'attempt' });
    expect(listView(tried, checkDraft(tried, { canReset: true }), false).error).toBe(
      'Keep at least 1 contract. To go back to the deploy config, use Reset to deploy config.'
    );
  });

  test('deployView: the reset needs a list set here; a list chain shows what a reset gives', () => {
    expect(deployView(listChain())).toEqual({ hidden: false, canReset: true, addresses: [A] });
    expect(deployView(rulesChain())).toEqual({ hidden: false, canReset: true, addresses: [] });
    expect(deployView(rulesDeploy())).toEqual({ hidden: true, canReset: false, addresses: [] });
    expect(deployView({ ...listChain(), source: 'deploy' })).toEqual({ hidden: false, canReset: false, addresses: [] });
  });
});

describe('the draft and the list in effect', () => {
  test('syncDraft follows the list in effect while the draft has no change, and keeps a changed draft', () => {
    const view = listChain();
    const draft = initialDraft(view);
    expect(syncDraft(undefined, view)).toEqual(draft);
    expect(syncDraft(draft, view)).toBe(draft);
    const later: TargetsView = { ...view, list: [{ address: C, label: null }], change: { operator: 'b@x.y', at: 2 } };
    expect(syncDraft(draft, later).rows.map(item => item.address)).toEqual([C]);
    const changed = apply(draft, { type: 'remove', key: 1 });
    expect(syncDraft(changed, later)).toBe(changed);
    expect(draftMoved(changed, later)).toBe(true);
    expect(draftMoved(changed, view)).toBe(false);
    expect(MOVED_TEXT).toMatch(/^The list in effect changed after you started to edit\./);
  });
});

describe('the review', () => {
  test('a list chain: added, removed and labels, each with its tone', () => {
    const items = diffItems(listChain(), [
      { address: B, label: 'Bridge' },
      { address: C, label: 'New' }
    ]);
    expect(items).toEqual([
      { address: C, kind: 'added', before: null, after: 'New' },
      { address: A, kind: 'removed', before: 'Across', after: null },
      { address: B, kind: 'label', before: null, after: 'Bridge' }
    ]);
    expect(items.map(item => diffBadge(item.kind))).toEqual([
      { tone: 'success', text: 'Added' },
      { tone: 'critical', text: 'Removed' },
      { tone: 'info', text: 'Label' }
    ]);
    expect(items.map(labelChangeText)).toEqual(['New', 'Across', 'No label → Bridge']);
  });

  test('a rules chain: turned on and off, and the stored address that no rule names', () => {
    const items = diffItems(rulesChain(), [
      { address: A, label: 'Agglayer' },
      { address: B, label: null },
      { address: E, label: 'The Compact' }
    ]);
    expect(items.map(item => [item.kind, item.address])).toEqual([
      ['on', B],
      ['off', C],
      ['label', A],
      ['dropped', OLD]
    ]);
    expect(diffBadge('off')).toEqual({ tone: 'critical', text: 'Turned off' });
    expect(diffBadge('dropped')).toEqual({ tone: 'neutral', text: 'No rule' });
    expect(labelChangeText(items[2] ?? { address: A, kind: 'label', before: null, after: null })).toBe(
      'Agglayer bridge → Agglayer'
    );
  });

  test('a reset: every contract of the deploy config, and the labels go', () => {
    const items = diffItems(rulesChain(), 'reset');
    expect(items.map(item => item.kind)).toEqual(['on', 'on', 'label', 'label', 'label', 'dropped']);
    expect(diffItems(listChain(), 'reset').map(item => item.kind)).toEqual(['removed', 'label']);
  });

  test('no change gives no line', () => {
    expect(diffItems(rulesDeploy(), rulesDeploy().list)).toEqual([]);
  });
});

describe('the footer', () => {
  test('edit with no change: Review is disabled', () => {
    const targets = listChain();
    expect(footer({ draft: initialDraft(targets), targets })).toMatchObject({
      summary: '',
      primaryLabel: 'Review',
      primaryAction: 'review',
      primaryDisabled: true,
      showBack: false,
      showDiscard: false,
      message: null
    });
  });

  test('edit with a change: the summary, Discard changes, and Review', () => {
    const targets = rulesDeploy();
    const draft = apply(initialDraft(targets), { type: 'off', key: 2 });
    expect(footer({ draft, targets })).toMatchObject({
      summary: 'Turn off 1.',
      warning: 'Deposits through the contract that you turn off on Base stop at once.',
      primaryDisabled: false,
      showDiscard: true
    });
  });

  test('edit with problems: the count, then the sentence after a Review; it follows the list', () => {
    const targets = listChain();
    const draft = apply(initialDraft(targets), { type: 'add' });
    expect(footer({ draft, targets }).summary).toBe('1 problem to fix.');
    const after = footer({ draft, targets, showProblems: true });
    expect(after.summary).toBe('');
    expect(after.message).toEqual({ tone: 'critical', text: 'Fix the problem in the list before you save.' });
    expect(problemsText(3)).toBe('Fix the 3 problems in the list before you save.');
    const two = apply(draft, { type: 'add' });
    expect(footer({ draft: two, targets, showProblems: true }).message?.text).toBe(
      'Fix the 2 problems in the list before you save.'
    );
    const fixed = apply(draft, { type: 'address', key: 3, value: addr(0x77) });
    expect(footer({ draft: fixed, targets, showProblems: true }).message).toBe(null);
  });

  test('a disabled Review says why', () => {
    const targets = listChain();
    expect(footer({ draft: initialDraft(targets), targets }).disabledReason).toBe(NO_CHANGE_TEXT);
    expect(footer({ draft: apply(initialDraft(targets), { type: 'remove', key: 1 }), targets }).disabledReason).toBe(
      null
    );
  });

  test('saved: the sentence shows until the next change', () => {
    const targets = listChain();
    expect(footer({ draft: initialDraft(targets), targets, savedText: SAVED_TEXT }).message).toEqual({
      tone: 'ok',
      text: 'Saved. Every Worker instance uses the new list within 10 seconds.'
    });
    const changed = apply(initialDraft(targets), { type: 'remove', key: 1 });
    expect(footer({ draft: changed, targets, savedText: SAVED_TEXT }).message).toBe(null);
  });

  test('review, saving, failed and session', () => {
    const targets = rulesChain();
    const draft = apply(initialDraft(targets), { type: 'on', key: 2 });
    const checked = checkDraft(draft, { canReset: true, chainName: 'Base' });
    const pending = saveRequest(draft, targets, checked.targets ?? []);
    const review = footer({ draft, targets, mode: 'review', pending });
    expect(review).toMatchObject({
      primaryLabel: 'Confirm save',
      primaryAction: 'send',
      showBack: true,
      showDiscard: false,
      message: { tone: 'muted', text: 'Check the change, then confirm it.' }
    });
    expect(review.summary).toMatch(/^Turn on 1\./);
    expect(footer({ draft, targets, mode: 'review', pending: 'reset' }).primaryLabel).toBe('Confirm reset');
    expect(footer({ draft, targets, mode: 'saving', pending })).toMatchObject({
      primaryLabel: 'Saving',
      primaryDisabled: true,
      busy: true
    });
    const failed = footer({ draft, targets, mode: 'failed', pending, failure: new ApiError({ kind: 'network' }) });
    expect(failed).toMatchObject({ primaryLabel: 'Try again', primaryAction: 'send', showBack: true });
    expect(failed.message?.text).toMatch(/The Worker did not answer, so the page cannot tell if the change was saved/);
    const refused = footer({
      draft,
      targets,
      mode: 'failed',
      pending,
      failure: new ApiError({
        kind: 'api',
        status: 400,
        code: 'invalid_request',
        message: 'targets.0.address must be a target of the call rules of the chain.'
      })
    });
    expect(refused.message?.text).toBe(
      'The Worker refused the request: targets.0.address must be a target of the call rules of the chain.'
    );
    expect(footer({ draft, targets, mode: 'session', pending })).toMatchObject({
      primaryLabel: 'Sign in again',
      primaryAction: 'sign-in',
      message: { tone: 'critical', text: SESSION_TEXT }
    });
  });

  test('the header sentence', () => {
    expect(subtitleText('Base')).toBe('Contracts that a relayed batch can call on Base');
  });
});
