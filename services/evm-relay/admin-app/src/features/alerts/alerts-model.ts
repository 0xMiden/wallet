// The low-gas email alerts: the bell of the header (the choice of one operator), the card of the Configuration tab (the
// sender of the alerts), and the result of a sender connection. Pure.
//
// The rules (the contract is AlertsView of src/admin/contract.ts):
// - The Worker sends an email when a chain has gas for `thresholdRelays` relays or fewer, from the Google account of
//   one operator (the sender). `available` is true exactly when a sender is connected.
// - Each operator gets the alerts by default and can turn their own alerts off. That choice is not in the change log.
// - `senderSupported` false: the dashboard does not use Google sign-in, so no sender can be connected and the choice
//   does nothing. A Worker that sends no `alerts` field has no alerts: no bell, no card.
// - Connect is a top-level navigation to the Worker. The Worker comes back to `/admin/?sender=<code>#configuration`.
import type { AlertsView } from '../../lib/api';
import { relativeTime } from '../../lib/format';

export const ALERTS_TITLE = 'Low-gas email alerts';
export const UNSUPPORTED_TEXT = 'Email alerts need Google sign-in on this Worker.';
export const NO_SENDER_TEXT = 'No sender is connected. Connect one in Configuration.';
export const CONNECT_GRANT_TEXT =
  'Google asks for permission to send email as you. The relay can send email with it and cannot read your email.';
export const DISCONNECT_TEXT = 'The relay stops sending low-gas alerts until an operator connects an account again.';

/** `on`, `off`: the choice of this operator, with a sender. `no-sender`: no alert goes out. `unsupported`: see above. */
export type BellState = 'on' | 'off' | 'no-sender' | 'unsupported';

export interface BellView {
  state: BellState;
  /** The accessible name of the bell button. */
  label: string;
  /** The switch "Email me" works (an optimistic write). */
  canSwitch: boolean;
}

export function bellView(view: AlertsView, enabled: boolean): BellView {
  if (!view.senderSupported) {
    return { state: 'unsupported', label: `${ALERTS_TITLE}: not set up on this Worker`, canSwitch: false };
  }
  if (view.sender === null) {
    return { state: 'no-sender', label: `${ALERTS_TITLE}: no sender is connected`, canSwitch: true };
  }
  return { state: enabled ? 'on' : 'off', label: `${ALERTS_TITLE}: ${enabled ? 'on' : 'off'}`, canSwitch: true };
}

/** The rule of the alerts for this operator, in the bell panel. */
export function personalRuleText(view: AlertsView): string {
  return (
    `The relay sends an email to ${view.email} when a chain has gas for ${view.thresholdRelays} relays or fewer, ` +
    'and again when it is still low a day later.'
  );
}

/** The state of the sender, under the switch of the bell panel. */
export function senderLineText(view: AlertsView): string {
  if (!view.senderSupported) return UNSUPPORTED_TEXT;
  return view.sender === null ? NO_SENDER_TEXT : `Sent from ${view.sender.email}.`;
}

/** The toast of a switch write that succeeded. */
export function alertsDoneText(enabled: boolean): string {
  return `${ALERTS_TITLE} are ${enabled ? 'on' : 'off'}.`;
}

/** The rule of the alerts for every operator, on the card. */
export function teamRuleText(view: AlertsView): string {
  return (
    `The relay sends an email when a chain has gas for ${view.thresholdRelays} relays or fewer, and one reminder a ` +
    'day while it stays low. Operators who signed in in the last 90 days get it, unless they turned it off.'
  );
}

export type SenderCardView =
  | { kind: 'unsupported'; text: string }
  | { kind: 'none'; text: string }
  | { kind: 'connected'; email: string; detail: string; mine: boolean };

/** The sender part of the card. `operator`: the email of the signed-in operator. */
export function senderCardView(view: AlertsView, operator: string, now: number): SenderCardView {
  if (!view.senderSupported) return { kind: 'unsupported', text: UNSUPPORTED_TEXT };
  if (view.sender === null) return { kind: 'none', text: 'No sender is connected. The relay sends no alert now.' };
  return {
    kind: 'connected',
    email: view.sender.email,
    detail: `Connected ${relativeTime(view.sender.at, now)}`,
    mine: view.sender.email.toLowerCase() === operator.toLowerCase()
  };
}

/** The toast of a test email that the Worker sent. */
export function testDoneText(email: string): string {
  return `A test email is on its way to ${email}.`;
}

/** The toast of a disconnect that succeeded. */
export const DISCONNECT_DONE_TEXT = 'The sender is disconnected. The relay sends no low-gas alert now.';

/** The query parameter that the Worker sets when it comes back from Google. */
export const SENDER_QUERY = 'sender';

/** The toast of a sender connection, from the code that the Worker sends back. An unknown code is a failure. */
export function senderReturnView(code: string): { tone: 'success' | 'error'; text: string } {
  switch (code) {
    case 'connected':
      return { tone: 'success', text: 'Your Google account sends the low-gas alerts now.' };
    case 'denied':
      return { tone: 'error', text: 'Google did not give the permission. No account was connected.' };
    case 'mismatch':
      return {
        tone: 'error',
        text: 'The Google account is not the account that you signed in with. Connect that same account.'
      };
    // `failed` comes also when another operator is the sender already: the sentence names no cause.
    default:
      return { tone: 'error', text: 'The account was not connected. Try again.' };
  }
}

/**
 * The sender code of a page URL, and the URL without it (the path, the other query parameters and the hash stay).
 * Null when the URL has no sender code.
 */
export function readSenderReturn(href: string): { code: string; cleanUrl: string } | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  const code = url.searchParams.get(SENDER_QUERY);
  if (code === null) return null;
  url.searchParams.delete(SENDER_QUERY);
  return { code, cleanUrl: `${url.pathname}${url.search}${url.hash}` };
}
