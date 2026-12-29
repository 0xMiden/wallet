/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { googleAuth } from './admin-auth-fakes';
import { ADMIN_URL, OPERATOR_EMAIL, adminFixture, refusal } from './admin-fakes';
import {
  FakeGoogle,
  LOW_STATE,
  REFRESH_TOKEN,
  captureConsole,
  consoleLines,
  expectNoSecret,
  sealedToken,
  type SendAnswer
} from './alerts-fakes';
import { TestSenders } from './harness';
import { ALERT_TEST_LIMIT, type AdminContext, type AdminHandler, type AlertsView } from '../src/admin/contract';
import {
  alertsViewOf,
  EMAIL_LIMITED,
  EMAIL_REFUSED,
  setAlerts,
  setAlertsSender,
  testAlert
} from '../src/admin/routes/alerts';
import { GOOGLE_REVOKE_URL } from '../src/alerts/gmail';
import type { ApiError } from '../src/errors';

const OTHER = 'other@miden.team';

interface Setup {
  senders: TestSenders;
  google: FakeGoogle;
}

const setupOf = (): Setup => ({ senders: new TestSenders(), google: new FakeGoogle() });

/** The context of one request with the body. The handlers do not read the path. */
function contextOf(setup: Setup, body: unknown, operator: string = OPERATOR_EMAIL): AdminContext {
  const { senders, google } = setup;
  return adminFixture({
    method: 'POST',
    path: '/admin/api/alerts',
    body,
    operator,
    senders,
    google: googleAuth(),
    googleFetch: google.fetch
  }).context;
}

async function answer(handler: AdminHandler, context: AdminContext): Promise<{ status: number; body: unknown }> {
  const response = await handler(context);
  const text = await response.text();
  expectNoSecret(text);
  return { status: response.status, body: JSON.parse(text) };
}

/** The ApiError of a refused request. Its message and its extra fields must hold no secret. */
async function refused(handler: AdminHandler, context: AdminContext): Promise<ApiError> {
  const error = await refusal(handler(context));
  expectNoSecret(`${error.message} ${JSON.stringify(error.extra)}`);
  return error;
}

async function connect(setup: Setup, email: string = OPERATOR_EMAIL, secret?: string): Promise<void> {
  const token = await sealedToken(REFRESH_TOKEN, secret);
  setup.senders.alertsStore.connectSender({ email, sealedToken: token, replace: null });
}

/** The newest entry of the change log. */
async function lastChange(setup: Setup): Promise<unknown> {
  const page = await setup.senders.settingsStore.auditPage({ limit: 10, before: null });
  expectNoSecret(JSON.stringify(page));
  return page.entries[0];
}

const senderEmail = (setup: Setup): string | undefined => setup.senders.alertsStore.runRead().sender?.email;

function view(overrides: Partial<AlertsView> = {}): AlertsView {
  return {
    available: false,
    enabled: true,
    thresholdRelays: 10,
    email: OPERATOR_EMAIL,
    sender: null,
    senderSupported: true,
    ...overrides
  };
}

beforeEach(() => captureConsole());

afterEach(() => {
  expectNoSecret(consoleLines.join('\n'));
  jest.restoreAllMocks();
});

describe('the alerts view', () => {
  it('shows the sender to every operator, and the choice of the signed-in operator only', async () => {
    const setup = setupOf();
    await connect(setup, OTHER);
    setup.senders.alertsStore.setEnabled(OPERATOR_EMAIL, false);
    const sender = { email: OTHER, at: setup.senders.alertsClock.now };
    await expect(alertsViewOf(contextOf(setup, {}))).resolves.toEqual(
      view({ available: true, enabled: false, sender })
    );
    await expect(alertsViewOf(contextOf(setup, {}, OTHER))).resolves.toEqual(
      view({ available: true, email: OTHER, sender })
    );
  });

  it('is null when the storage does not answer, with one fixed log line', async () => {
    const setup = setupOf();
    setup.senders.alertsError = new Error(`down ${REFRESH_TOKEN}`);
    await expect(alertsViewOf(contextOf(setup, {}))).resolves.toBeNull();
    expect(consoleLines).toEqual(['evm-relay: the alert settings could not be read.']);
  });
});

it.each<[string, AdminHandler, unknown]>([
  ['alerts', setAlerts, {}],
  ['alerts', setAlerts, { enabled: 'false' }],
  ['alerts', setAlerts, { enabled: false, email: OTHER }],
  ['alerts/sender', setAlertsSender, { connected: true }],
  ['alerts/sender', setAlertsSender, { connected: false, email: OTHER }],
  ['alerts/test', testAlert, { to: OTHER }]
])('POST %s refuses the body %#: 400 invalid_request, and removes nothing', async (_route, handler, body) => {
  const setup = setupOf();
  await connect(setup);
  await expect(refused(handler, contextOf(setup, body))).resolves.toMatchObject({
    status: 400,
    code: 'invalid_request'
  });
  expect(senderEmail(setup)).toBe(OPERATOR_EMAIL);
  expect(setup.senders.alertsStore.read(OPERATOR_EMAIL, false).enabled).toBe(true);
  expect(setup.google.requests).toEqual([]);
});

describe('POST /admin/api/alerts', () => {
  it('turns the alerts of the signed-in operator off and on, and changes no other row', async () => {
    const setup = setupOf();
    const off = await answer(setAlerts, contextOf(setup, { enabled: false }));
    expect(off).toEqual({ status: 200, body: { alerts: view({ enabled: false }) } });
    expect(setup.senders.alertsStore.read(OTHER, false).enabled).toBe(true);
    const on = await answer(setAlerts, contextOf(setup, { enabled: true }));
    expect(on.body).toEqual({ alerts: view() });
  });
});

describe('POST /admin/api/alerts/sender', () => {
  it('removes the sender of any operator, clears the alert state, revokes the token once, and logs the change', async () => {
    const setup = setupOf();
    await connect(setup, OTHER);
    expect(setup.senders.alertsStore.runStore('{}', LOW_STATE)).toBe(true);
    const result = await answer(setAlertsSender, contextOf(setup, { connected: false }));
    expect(result).toEqual({ status: 200, body: { alerts: view() } });
    expect(setup.senders.alertsStore.runRead()).toEqual({ sender: null, state: '{}' });
    const revokes = setup.google.to(GOOGLE_REVOKE_URL);
    expect(revokes).toHaveLength(1);
    expect(new URLSearchParams(revokes[0]?.body).get('token')).toBe(REFRESH_TOKEN);
    expect(revokes[0]?.init).toMatchObject({ method: 'POST', redirect: 'manual' });
    await expect(lastChange(setup)).resolves.toMatchObject({
      action: 'alert_sender_disconnected',
      by: OPERATOR_EMAIL,
      before: OTHER,
      after: null
    });
  });

  it('answers 200 when the revocation fails, and makes no second try', async () => {
    const setup = setupOf();
    await connect(setup);
    setup.google.revokeStatus = 503;
    const result = await answer(setAlertsSender, contextOf(setup, { connected: false }));
    expect(result.status).toBe(200);
    expect(setup.google.to(GOOGLE_REVOKE_URL)).toHaveLength(1);
    expect(senderEmail(setup)).toBeUndefined();
  });
});

describe('POST /admin/api/alerts/test', () => {
  it('sends one test email from the sender to the signed-in operator only', async () => {
    const setup = setupOf();
    await connect(setup, OTHER);
    setup.senders.alertsStore.recordOperator('third@miden.team');
    const result = await answer(testAlert, contextOf(setup, {}));
    expect(result).toEqual({ status: 200, body: { sent: true } });
    const messages = setup.google.messages();
    expect(messages).toHaveLength(1);
    expect(messages[0]?.to).toEqual([OPERATOR_EMAIL]);
    expect(messages[0]?.headers.get('from')).toBe(OTHER);
    expect(messages[0]?.text).toContain(`${ADMIN_URL}/admin/`);
    expectNoSecret(messages[0]?.text ?? '');
  });

  it(`allows ${ALERT_TEST_LIMIT} tests for each operator in one hour, then answers 429`, async () => {
    const setup = setupOf();
    await connect(setup);
    for (let index = 0; index < ALERT_TEST_LIMIT; index += 1) {
      expect((await answer(testAlert, contextOf(setup, {}))).status).toBe(200);
    }
    await expect(refused(testAlert, contextOf(setup, {}))).resolves.toMatchObject({
      status: 429,
      code: 'rate_limited',
      extra: { retryAfter: 3600 },
      headers: { 'Retry-After': '3600' }
    });
    expect(setup.google.messages()).toHaveLength(ALERT_TEST_LIMIT);
    // Another operator has its own count, and the count ends after one hour.
    expect((await answer(testAlert, contextOf(setup, {}, OTHER))).status).toBe(200);
    setup.senders.alertsClock.now += 60 * 60 * 1000;
    expect((await answer(testAlert, contextOf(setup, {}))).status).toBe(200);
  });

  it('answers 400 with no sender, and with a sender that does not open', async () => {
    const setup = setupOf();
    const noSender = { status: 400, code: 'invalid_request', message: 'No sender is connected.' };
    await expect(refused(testAlert, contextOf(setup, {}))).resolves.toMatchObject(noSender);
    await connect(setup, OTHER, 'GOCSPX-old-secret');
    await expect(refused(testAlert, contextOf(setup, {}))).resolves.toMatchObject(noSender);
    expect(setup.google.requests).toEqual([]);
  });

  it('removes the sender and answers 502 when Google refused the refresh token', async () => {
    const setup = setupOf();
    await connect(setup, OTHER);
    setup.google.token = 'invalid_grant';
    await expect(refused(testAlert, contextOf(setup, {}))).resolves.toMatchObject({
      status: 502,
      code: 'email_failed',
      message: EMAIL_REFUSED
    });
    expect(senderEmail(setup)).toBeUndefined();
    await expect(lastChange(setup)).resolves.toMatchObject({
      action: 'alert_sender_disconnected',
      by: 'relay',
      before: OTHER,
      after: null
    });
  });

  it.each<[SendAnswer, string, string | undefined]>([
    ['unauthorized', EMAIL_REFUSED, undefined],
    ['rate_limited', EMAIL_LIMITED, OPERATOR_EMAIL]
  ])('answers the Gmail answer %s with 502 and the fixed message', async (send, message, senderAfter) => {
    const setup = setupOf();
    await connect(setup);
    setup.google.send = send;
    await expect(refused(testAlert, contextOf(setup, {}))).resolves.toMatchObject({
      status: 502,
      code: 'email_failed',
      message
    });
    expect(senderEmail(setup)).toBe(senderAfter);
  });
});
