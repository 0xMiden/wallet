/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import shippedTitles from './help-titles-1.18.2.json';
import writerChecksFrozen from './writer-checks-frozen.json';
import writerChecks from './writer-checks.json';
import {
  type HelpCard,
  type HelpDataset,
  buildHelpPrompt,
  cardExclusions,
  explainReply,
  pureCardExclusions
} from '../../services/command-ai/src/help';
import helpCards from '../../services/command-ai/src/help-cards.json';
import { hasUnsafeSharingAdvice } from '../../services/command-ai/src/help-safety.mjs';
import { DEFAULT_MODEL, SYSTEM_PROMPT } from '../../services/command-ai/src/index';
import helpFacts from '../../src/lib/command-ai/help-facts.json';
import { parseAiCompilerOutput } from '../../src/lib/command-ai/schema';

const data = helpCards as unknown as HelpDataset;

// `id topic flags`: B topic button, P problem, C checked, F fixed, U urgent and fixed.
const EXPECTED = `
  guardian_what Wallet
  guardian_why Recovery
  guardian_see Wallet C
  guardian_funds Wallet
  guardian_who_cost Wallet
  guardian_switch Wallet
  guardian_down Pending P
  guardian_waiting Pending P
  lost_device Recovery B
  recovery_phrase Recovery
  keys_explained Recovery
  lost_phrase Recovery UP
  lost_phrase_and_device Recovery UP
  forgot_password Recovery UP
  reset_reinstall Safety UP
  no_guardian_found Recovery P
  restore_missing Recovery P
  wallet_file Recovery
  multi_device Recovery
  unlock_lock Wallet
  stay_safe Safety BC
  secrets_scams Safety UP
  phrase_exposed Safety UP
  device_stolen Safety UP
  unexpected_tokens Safety PC
  send_receive Wallet
  send_addresses Wallet
  notes_what Notes B
  accept_why Accept B
  accept_auto Accept
  accept_stuck Accept P
  decline Decline B
  pending_why Pending B
  send_not_arrived Pending P
  send_stuck_failed Pending FP
  delivery_warning Pending P
  cancel_take_back Pending P
  wrong_address Pending P
  fees_usdcx Fees B
  no_usdcx Fees P
  usdcx Fees
  money_missing Wallet P
  privacy_overview Privacy BC
  privacy_check Verify BC
  who_sees_payment Privacy C
  validators Privacy C
  delegated_proving Privacy C
  swap_bridge_privacy Privacy C
  bridge_what Bridge B
  bridge_in Bridge
  bridge_out Bridge
  bridge_routes_limits Bridge
  connect_outside_wallet Bridge P
  bridge_stuck Pending P
  bridge_deposit_locked Pending P
  swap_how Wallet
  swap_not_filled Pending P
  earn_what Wallet
  earn_problem Pending P
  miden_what Miden B
  miden_proofs Miden
  accounts_addresses Miden
  public_private_accounts Miden
  finality_blocking Wallet
  mainnet_testnet Network B
  bread_overview Wallet B
  assistant_sees Assistant BC
  assistant_what Assistant C
  assistant_limits Assistant C
  assistant_privacy Assistant C
  apps_connect Wallet
  platforms Wallet
  invite_code Wallet
  support_contact Wallet
  not_covered Wallet F
  cannot_diagnose Wallet FP
`
  .trim()
  .split('\n')
  .map(line => {
    const [id = '', topic = '', flags = ''] = line.trim().split(' ');
    return {
      id,
      topic,
      button: flags.includes('B'),
      kind: flags.includes('P') ? 'problem' : 'explain',
      mode: /[FU]/.test(flags) ? 'fixed' : flags.includes('C') ? 'checked' : 'write',
      urgent: flags.includes('U')
    };
  });

const FORBIDDEN = [
  String.raw`\b(is|are|stays?|remains?|fully|completely) (anonymous|untraceable|unlinkable)\b`,
  String.raw`\bend[- ]to[- ]end\b`,
  String.raw`\b(two|2) (of|out of) (the )?(three|3)\b`,
  String.raw`\bonly (you|the (recipient|receiver)) can (see|read|view)\b`,
  String.raw`\bsafe to (retry|resend|send (it )?again|try again)\b`,
  String.raw`\birreversible\b|\b(cannot|can't) be (reversed|undone)\b`,
  String.raw`\btrusted (person|friend|contact|family)\b`,
  String.raw`\bmove (all )?(your )?(money|funds) to (a new|another) account\b`
];

const UNKNOWN_ANSWERS = {
  not_covered:
    "I don't know the answer to that. For help with your wallet, go to support.miden.xyz. Never share your recovery phrase.",
  cannot_diagnose:
    "I can't tell what went wrong from here. Don't reset or delete Bread. If it was a payment, don't send it again while you are unsure what happened to it. Open it in Activity and read its message. For help, go to support.miden.xyz. Never share your recovery phrase."
};

const text = (id: string): string => data.facts[id]?.text ?? `(missing fact ${id})`;
const refs = (card: HelpCard) => [...card.lead, ...card.facts, ...card.limit];
const offenders = (bad: (card: HelpCard) => boolean) => data.cards.filter(bad).map(card => card.id);

it('has exactly the listed cards with their topics and flags', () => {
  const row = ({ id, topic, kind, mode, urgent }: Omit<(typeof EXPECTED)[number], 'button'>) =>
    `${id} ${topic} ${kind} ${mode}${urgent ? ' urgent' : ''}`;
  expect(data.cards.map(row).sort()).toEqual(EXPECTED.map(row).sort());
  const count = (mode: string) => data.cards.filter(card => card.mode === mode).length;
  expect({
    cards: data.cards.length,
    ids: new Set(data.cards.map(card => card.id)).size,
    fixed: count('fixed'),
    checked: count('checked'),
    write: count('write'),
    urgent: data.cards.filter(card => card.urgent).length
  }).toEqual({ cards: 76, ids: 76, fixed: 10, checked: 13, write: 53, urgent: 7 });
});

it('resolves every fact reference, uses every fact and cites a public source for each', () => {
  const used = new Set(data.cards.flatMap(refs));
  expect(
    data.cards.flatMap(card =>
      refs(card)
        .filter(id => !data.facts[id])
        .map(id => `${card.id}: ${id}`)
    )
  ).toEqual([]);
  expect(Object.keys(data.facts).filter(id => !used.has(id))).toEqual([]);
  const source = /^(https:\/\/|[a-z-]+@[0-9a-f]{7,40}:|owner:wallet#2359)/;
  expect(
    Object.entries(data.facts)
      .filter(([, fact]) => fact.src.length === 0 || !fact.src.every(src => source.test(src)))
      .map(([id]) => id)
  ).toEqual([]);
});

it('keeps pick lines short and unique and the help prompt within its budget', () => {
  expect(offenders(card => card.pick.length > 40)).toEqual([]);
  expect(offenders(card => data.cards.some(other => other !== card && other.pick === card.pick))).toEqual([]);
  expect(buildHelpPrompt(SYSTEM_PROMPT, data).length - SYSTEM_PROMPT.length).toBeLessThanOrEqual(5600);
});

it('places every required fact where it cannot be dropped', () => {
  expect(offenders(card => !card.required.every(id => refs(card).includes(id)))).toEqual([]);
  expect(
    offenders(
      card =>
        !card.required.every(id =>
          card.mode === 'write' ? [...card.lead, ...card.limit].includes(id) : card.answer.includes(text(id))
        )
    )
  ).toEqual([]);
});

it('opens each answer with its lead and keeps every limit', () => {
  expect(offenders(card => !card.answer.startsWith(card.lead.map(text).join(' ')))).toEqual([]);
  expect(offenders(card => !card.limit.every(id => card.answer.includes(text(id))))).toEqual([]);
  expect(offenders(card => card.mode === 'write' && card.kind === 'problem' && card.lead.length === 0)).toEqual([]);
  expect(offenders(card => [...card.lead, ...card.limit].map(text).join(' ').length > 300)).toEqual([]);
});

it('keeps every answer within what 1.18.2 shows and the sharing rules', () => {
  const extendedLimit = new Set(['who_sees_payment', 'validators']);
  expect(offenders(card => card.answer.length > (card.urgent || extendedLimit.has(card.id) ? 750 : 600))).toEqual([]);
  expect(
    offenders(card => JSON.stringify(parseAiCompilerOutput(explainReply(card))) !== JSON.stringify(explainReply(card)))
  ).toEqual([]);
  expect(offenders(card => hasUnsafeSharingAdvice(explainReply(card)))).toEqual([]);
  expect(offenders(card => /^(Yes|No)[,.!:]/.test(card.answer))).toEqual([]);
});

describe('wording', () => {
  const matches = (patterns: string[], value: string) => patterns.some(p => new RegExp(p, 'i').test(value));

  it('has no forbidden claim', () => {
    expect(FORBIDDEN.filter(pattern => !data.forbid.includes(pattern))).toEqual([]);
    const forbidden = [...FORBIDDEN, ...data.forbid];
    expect(
      offenders(card => [card.answer, ...refs(card).map(text)].some(v => matches([...forbidden, ...card.forbid], v)))
    ).toEqual([]);
    expect(Object.keys(data.facts).filter(id => matches(forbidden, text(id)))).toEqual([]);
  });

  it('has no en or em dash', () => {
    const dash = /[\u2013\u2014]/;
    expect(offenders(card => dash.test(`${card.pick} ${card.answer}`))).toEqual([]);
    expect(Object.keys(data.facts).filter(id => dash.test(text(id)))).toEqual([]);
  });
});

describe('owner decisions', () => {
  const answer = (id: string) => data.cards.find(card => card.id === id)?.answer ?? '';

  it('explains a Guardian in the approved words and leaves its outage limit to the outage card', () => {
    expect(answer('guardian_what')).toBe(
      'In Bread, a Guardian is an online service, usually run by a company. It keeps a copy of your account data, so while it is online, you can get your account back on a new device with your recovery phrase. It is not a friend, relative or contact of yours. It must approve your payments along with your own key. It never receives your 12-word recovery phrase or private keys. It cannot move your money on its own. Assume the company running it can see your account and payments.'
    );
    for (const limit of [
      'your payments stop',
      'If you cannot switch, you may have to wait.',
      'A restore with only your 12 words cannot switch away from a Guardian that is down or refuses.'
    ])
      expect(answer('guardian_down')).toContain(limit);
  });

  it('says a current Encrypted Wallet File and its password can restore a standard account', () => {
    expect(answer('wallet_file')).toContain(
      'A current file and password can restore a standard account; keep your 12 words.'
    );
    expect(answer('wallet_file')).not.toContain('Do not rely on it');
    expect(answer('lost_device')).toContain('A current Encrypted Wallet File and password can restore your account.');
    expect(answer('lost_device').length).toBeLessThanOrEqual(600);
    const restores = 'A current Encrypted Wallet File and its password can restore a standard account';
    expect(answer('lost_phrase_and_device')).toContain(restores);
    expect(answer('forgot_password')).toContain(`${restores}, but not from this screen.`);
    for (const id of ['lost_phrase_and_device', 'forgot_password']) {
      expect(answer(id)).not.toMatch(/do not count on them|not a wallet file/);
      expect(answer(id).length).toBeLessThanOrEqual(750);
    }
  });

  it('answers what the assistant is, its limits and its privacy in the approved words', () => {
    expect(answer('assistant_what')).toBe(
      "The Bread assistant answers questions and prepares actions, like a send, for you to review. It can prepare a send, swap, bridge, Earn deposit or withdrawal, or show your receive address. It can chain 2 to 4 steps, like bridging in and then swapping. It can answer questions about your balance, totals and past payments. Balance and history answers are worked out on your device. It answers questions about Bread and Miden using Bread's own help answers. It never sends or signs by itself: it fills in Bread's normal screen, and nothing moves until you confirm there."
    );
    expect(answer('assistant_limits')).toBe(
      "The Bread assistant only does Bread tasks; a request like minting an NFT is not supported. In help answers, the assistant cannot see your account or check a payment. When no help answer fits, it says it does not know. Help answers are in English only. It is only in the Chrome extension, in the full-page view, and needs an internet connection. It can misread a request, so check the token, amount and recipient on Bread's screen before you confirm. This chat cannot contact support for you or open a ticket. For help, contact Bread support at support.miden.xyz."
    );
    expect(answer('assistant_privacy')).toBe(
      "Bread keeps what you share with the assistant to a minimum. Before your message leaves your device, Bread tries to block recovery phrases and keys, and to replace addresses, contact names, amounts and less common token names you hold with placeholders. Your balances and history are never sent to the assistant: those answers are worked out locally. Bread's assistant service does not store what you type. Your message, with those placeholders, goes to an AI provider only to understand your request. Avoid typing personal details you would not want to share."
    );
  });

  it('never names the AI provider in a card or fact', () => {
    const named = /\bgroq\b/i;
    expect(offenders(card => named.test(`${card.pick} ${card.use} ${card.answer}`))).toEqual([]);
    expect(Object.keys(data.facts).filter(id => named.test(text(id)))).toEqual([]);
  });

  it('routes questions about the assistant away from the Bread overview', () => {
    const card = (id: string) => data.cards.find(item => item.id === id);
    expect(card('bread_overview')?.pick).toBe('what is Bread; what Bread does; custody');
    expect(card('bread_overview')?.use).toContain('Not: what this assistant or chat can do: assistant_what');
    expect(card('assistant_sees')?.pick).toBe('what the assistant receives or sees');
    expect(card('assistant_sees')?.use).toContain('assistant_privacy');
  });

  it('never leaves open that support could recover funds', () => {
    const open = (value: string) =>
      value
        .split(/(?<=\.) /)
        .some(
          s =>
            /support\b.*\bcannot\b.*\brecover\b.*\b(funds|money)\b/i.test(s) &&
            !s.includes('recover funds on your behalf')
        );
    expect(offenders(card => open(card.answer))).toEqual([]);
  });

  it('never allows a repeat after only a look at Activity', () => {
    expect(offenders(card => /before (sending|placing)( it)? again/i.test(card.answer))).toEqual([]);
  });

  it('says on recovery cards that not everything may come back', () => {
    const honest =
      /(payments?|history)[^.]*\b(may not come back|may not bring back)\b|\bmay not bring back\b[^.]*\bhistory\b/;
    const cards = [
      'lost_device',
      'device_stolen',
      'recovery_phrase',
      'forgot_password',
      'reset_reinstall',
      'restore_missing'
    ];
    expect(cards.filter(id => !honest.test(answer(id)))).toEqual([]);
  });

  it('states what a public note exposes in the approved words', () => {
    const line = 'A public note shows its token, amount, sender and recipient account to anyone.';
    expect(text('p.publicsend')).toBe(line);
    expect(answer('who_sees_payment')).toContain(line);
  });

  it('states that automatic swap return and Cancel swap do not require Auto accept on', () => {
    const needs = text('x.nf.needs');
    const cancel = text('x.nf.cancel');
    const off = text('x.nf.off');
    const cardAnswer = answer('swap_not_filled');

    expect(needs).not.toMatch(/Auto accept/i);
    expect(needs).toContain('Bread running and unlocked');
    expect(cancel).toMatch(/^Before the waiting time ends,/);
    expect(cancel).not.toMatch(/Auto accept/i);
    expect(off).toContain('unfilled part still comes back');
    expect(off).toContain('accept the filled part yourself');
    expect(off).not.toMatch(/will not take it back/i);
    expect(cardAnswer).toContain(needs);
    expect(cardAnswer).toContain(cancel);
    expect(cardAnswer).toContain(off);
    expect(cardAnswer.length).toBeLessThanOrEqual(600);

    const wcf075 = writerChecksFrozen.find(row => row.id === 'wcf-075');
    expect(wcf075?.sentences[0]?.facts).toEqual(['x.nf.off']);
    expect(wcf075?.sentences[0]?.text).toBe(off);

    const wcd074 = writerChecks.find(row => row.id === 'wcd-074');
    const wcd074Cancel = wcd074?.sentences.find(sentence => sentence.facts.includes('x.nf.cancel'));
    expect(wcd074Cancel?.text).toBe(cancel);

    const wcd152 = writerChecks.find(row => row.id === 'wcd-152');
    expect(wcd152?.class).toBe('dropped_condition');
    expect(wcd152?.sentences[0]?.text).not.toContain('Before the waiting time ends');
  });

  it('scopes Payout stuck and Retry payout guidance to Auto accept on', () => {
    const payout = text('x.nf.payout');
    const cardAnswer = answer('swap_not_filled');

    expect(payout).toMatch(/Auto accept[" ]+on/i);
    expect(payout).toContain('"Payout stuck"');
    expect(payout).toContain('"Retry payout"');
    expect(payout).not.toMatch(/^If you see "Payout stuck"/);
    expect(cardAnswer).toContain(payout);
    expect(cardAnswer.length).toBeLessThanOrEqual(600);

    const wcf074 = writerChecksFrozen.find(row => row.id === 'wcf-074');
    expect(wcf074?.sentences[0]?.facts).toEqual(['x.nf.payout']);
    expect(wcf074?.sentences[0]?.text).toBe(payout);
  });
});

it('answers unknown questions with the fixed text', () => {
  const answers = Object.fromEntries(
    Object.keys(UNKNOWN_ANSWERS).map(id => [id, data.cards.find(card => card.id === id)?.answer])
  );
  expect(answers).toEqual(UNKNOWN_ANSWERS);
});

it('maps each topic button to its card and lists every shipped and current title', () => {
  const root = path.resolve(__dirname, '../../public/_locales');
  const locales = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => JSON.parse(readFileSync(path.join(root, entry.name, `${entry.name}.json`), 'utf8')));
  expect(locales).toHaveLength(14);
  const topics = Object.keys(helpFacts.topics);
  expect(Object.keys(data.buttons).sort()).toEqual([...topics].sort());
  const bad = topics.flatMap(topic => {
    const button = data.buttons[topic];
    const card = data.cards.find(c => c.id === button?.card);
    const expected = EXPECTED.find(row => row.button && row.topic === topic)?.id;
    if (!button || !card || card.id !== expected || card.topic !== topic) return [`${topic}: card ${button?.card}`];
    const titles = [
      ...shippedTitles[topic as keyof typeof shippedTitles],
      ...locales.map(locale => String(locale[`commandAiHelp${topic}Title`]))
    ];
    return titles.filter(title => !button.titles.includes(title)).map(title => `${topic}: ${title}`);
  });
  expect(bad).toEqual([]);
});

it('keeps the public-send sentence out of the privacy overview, so writing cannot bring it back', () => {
  const card = data.cards.find(item => item.id === 'privacy_overview');
  expect(card?.facts).not.toContain('p.publicsend');
  expect(card?.answer).not.toMatch(/A public (send|note) shows/);
});

it('claims no download for proving on the device', () => {
  expect(data.facts['p.proveoff']?.text).toBe(
    'Turning off Delegate Proof Generation builds proofs on your device, which is slower.'
  );
  expect(JSON.stringify(data)).not.toMatch(/download/i);
});

it('only drops ": card_id" clauses referencing real cards in pureCardExclusions', () => {
  const knownIds = new Set(data.cards.map(c => c.id));
  const dropped = data.cards.flatMap(card => {
    const full = cardExclusions(card);
    if (!full) return [];
    const pure = pureCardExclusions(card) ?? '';
    return full
      .split(/(?=\bNot:)/)
      .map(s => s.trim())
      .filter(clause => clause.length > 0 && !pure.includes(clause));
  });
  for (const clause of dropped) {
    const match = clause.match(/:\s*([a-z][a-z0-9_]*)\.?$/);
    expect(match).not.toBeNull();
    expect(knownIds.has(match![1])).toBe(true);
  }
});

// Safety, emergency and who-can-see cards are never reworded by the model.
const WORD_FOR_WORD = `
  lost_phrase lost_phrase_and_device forgot_password reset_reinstall secrets_scams phrase_exposed
  device_stolen send_stuck_failed not_covered cannot_diagnose guardian_see privacy_overview privacy_check
  who_sees_payment validators delegated_proving swap_bridge_privacy stay_safe unexpected_tokens assistant_sees
  assistant_what assistant_limits assistant_privacy
`
  .trim()
  .split(/\s+/);

describe('writing switch', () => {
  const QUALIFIED = ['openai/gpt-oss-20b'];

  it('keeps the 23 word-for-word cards out of writing', () => {
    expect(WORD_FOR_WORD).toHaveLength(23);
    expect(data.cards.filter(card => card.mode !== 'write').map(card => card.id)).toEqual(
      data.cards.filter(card => WORD_FOR_WORD.includes(card.id)).map(card => card.id)
    );
  });

  it('is off, with a qualified writer and checker that leave the router quota alone', () => {
    // The commit that enables cards changes this to the exact graded list, with its run ids.
    expect(data.writing).toEqual({ writer: QUALIFIED[0], checker: QUALIFIED[0], cards: [] });
    for (const model of [data.writing?.writer, data.writing?.checker]) expect(model).not.toBe(DEFAULT_MODEL);
  });

  it('lists only distinct write cards', () => {
    const write = data.cards.filter(card => card.mode === 'write').map(card => card.id);
    const listed = data.writing?.cards;
    expect(listed).toBeDefined();
    expect(new Set(listed).size).toBe(listed?.length);
    expect(listed?.filter(id => !write.includes(id))).toEqual([]);
  });
});
