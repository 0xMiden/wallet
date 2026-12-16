// The low-gas email alerts: the bell, the sentences, the sender card and the result of a sender connection.
import { describe, expect, test } from '@jest/globals';

import type { AlertsView } from '../../../lib/api';
import {
  NO_SENDER_TEXT,
  UNSUPPORTED_TEXT,
  alertsDoneText,
  bellView,
  personalRuleText,
  readSenderReturn,
  senderCardView,
  senderLineText,
  senderReturnView,
  teamRuleText,
  testDoneText
} from '../alerts-model';

const NOW = 1_800_000_000_000;

function alerts(patch: Partial<AlertsView> = {}): AlertsView {
  return {
    available: true,
    enabled: true,
    thresholdRelays: 10,
    email: 'ops@miden.team',
    sender: { email: 'Lead@miden.team', at: NOW - 3_600_000 },
    senderSupported: true,
    ...patch
  };
}

describe('bellView', () => {
  test('on and off with a sender', () => {
    expect(bellView(alerts(), true)).toEqual({ state: 'on', label: 'Low-gas email alerts: on', canSwitch: true });
    expect(bellView(alerts(), false)).toEqual({ state: 'off', label: 'Low-gas email alerts: off', canSwitch: true });
  });

  test('no sender: the choice still works, the bell says why no alert goes out', () => {
    expect(bellView(alerts({ available: false, sender: null }), true)).toMatchObject({
      state: 'no-sender',
      canSwitch: true
    });
  });

  test('a Worker that cannot connect a sender has no working switch', () => {
    expect(bellView(alerts({ available: false, sender: null, senderSupported: false }), true)).toMatchObject({
      state: 'unsupported',
      canSwitch: false
    });
  });
});

describe('the sentences', () => {
  test('the rule for this operator', () => {
    expect(personalRuleText(alerts())).toBe(
      'The relay sends an email to ops@miden.team when a chain has gas for 10 relays or fewer, and again when it is still low a day later.'
    );
  });

  test('the rule for the team', () => {
    expect(teamRuleText(alerts({ thresholdRelays: 25 }))).toBe(
      'The relay sends an email when a chain has gas for 25 relays or fewer, and one reminder a day while it stays low. Operators who signed in in the last 90 days get it, unless they turned it off.'
    );
  });

  test('the sender line of the bell', () => {
    expect(senderLineText(alerts())).toBe('Sent from Lead@miden.team.');
    expect(senderLineText(alerts({ available: false, sender: null }))).toBe(NO_SENDER_TEXT);
    expect(senderLineText(alerts({ senderSupported: false, sender: null, available: false }))).toBe(UNSUPPORTED_TEXT);
  });

  test('the toasts', () => {
    expect(alertsDoneText(true)).toBe('Low-gas email alerts are on.');
    expect(alertsDoneText(false)).toBe('Low-gas email alerts are off.');
    expect(testDoneText('ops@miden.team')).toBe('A test email is on its way to ops@miden.team.');
  });
});

describe('senderCardView', () => {
  test('a connected sender, and whether it is the signed-in operator', () => {
    expect(senderCardView(alerts(), 'lead@miden.team', NOW)).toMatchObject({
      kind: 'connected',
      email: 'Lead@miden.team',
      mine: true
    });
    expect(senderCardView(alerts(), 'ops@miden.team', NOW)).toMatchObject({ mine: false });
    const view = senderCardView(alerts(), 'ops@miden.team', NOW);
    expect(view.kind === 'connected' ? view.detail : '').toMatch(/^Connected /);
  });

  test('no sender, and a Worker without Google sign-in', () => {
    expect(senderCardView(alerts({ available: false, sender: null }), 'ops@miden.team', NOW).kind).toBe('none');
    expect(senderCardView(alerts({ senderSupported: false }), 'ops@miden.team', NOW)).toEqual({
      kind: 'unsupported',
      text: UNSUPPORTED_TEXT
    });
  });
});

describe('the sender return', () => {
  test('each code has a sentence; an unknown code is a failure', () => {
    expect(senderReturnView('connected').tone).toBe('success');
    expect(senderReturnView('denied')).toEqual({
      tone: 'error',
      text: 'Google did not give the permission. No account was connected.'
    });
    expect(senderReturnView('mismatch').text).toMatch(/not the account that you signed in with/);
    expect(senderReturnView('failed')).toEqual(senderReturnView('something-else'));
    expect(senderReturnView('failed')).toEqual({ tone: 'error', text: 'The account was not connected. Try again.' });
  });

  test('reads the code and keeps the rest of the URL', () => {
    expect(readSenderReturn('https://relay.example.org/admin/?sender=connected#configuration')).toEqual({
      code: 'connected',
      cleanUrl: '/admin/#configuration'
    });
    expect(readSenderReturn('https://relay.example.org/admin/?mock=x&sender=denied#overview')).toEqual({
      code: 'denied',
      cleanUrl: '/admin/?mock=x#overview'
    });
    expect(readSenderReturn('https://relay.example.org/admin/#configuration')).toBeNull();
  });
});
