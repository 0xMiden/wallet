/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { adminFixture, ADMIN_URL, OPERATOR_EMAIL, type AdminFixture } from './admin-fakes';
import {
  ACCESS_TOKEN,
  CLIENT_ID,
  CLIENT_SECRET,
  FakeGoogle,
  REFRESH_TOKEN,
  captureConsole,
  consoleLines,
  expectNoSecret,
  googleAuth,
  sealedToken,
  type SendAnswer
} from './alerts-fakes';
import { TestSenders } from './harness';
import { ALERT_TEST_LIMIT, type AdminHandler, type AlertsView } from '../src/admin/contract';
import {
  alertsViewOf,
  EMAIL_LIMITED,
  EMAIL_NOT_SENT,
  EMAIL_REFUSED,
  setAlerts,
  setAlertsSender,
  testAlert
} from '../src/admin/routes/alerts';
import { GOOGLE_API } from '../src/config';
import { ApiError } from '../src/errors';

const OTHER = 'other@miden.team';

interface Setup {
  senders: TestSenders;
  google: FakeGoogle;
}

function setupOf(): Setup {
  return { senders: new TestSenders(), google: new FakeGoogle() };
}

/** The context of one request of the `google` provider (or `access` with `access: true`). */
function fixtureOf(
  setup: Setup,
  path: string,
  body: unknown,
  options: { access?: boolean; operator?: string } = {}
): AdminFixture {
  const common = { method: 'POST', path, body, senders: setup.senders, googleFetch: setup.google.fetch };
  const withOperator = options.operator === undefined ? common : { ...common, operator: options.operator };
  if (options.access === true) return adminFixture(withOperator);
  return adminFixture({ ...withOperator, provider: 'google', google: googleAuth() });
}

async function answer(handler: AdminHandler, fixture: AdminFixture): Promise<{ status: number; body: unknown }> {
  const response = await handler(fixture.context);
  const text = await response.text();
  expectNoSecret(text);
  return { status: response.status, body: JSON.parse(text) };
}

/** The ApiError of a refused request. */
async function refusal(handler: AdminHandler, fixture: AdminFixture): Promise<ApiError> {
  try {
    await handler(fixture.context);
  } catch (error) {
    if (error instanceof ApiError) {
      expectNoSecret(`${error.message} ${JSON.stringify(error.extra)}`);
      return error;
    }
    throw error;
  }
  throw new Error('The route did not refuse the request.');
}

async function connect(setup: Setup, email: string = OPERATOR_EMAIL, secret: string = CLIENT_SECRET): Promise<void> {
  setup.senders.alertsStore.connectSender({
    email,
    sealedToken: await sealedToken(REFRESH_TOKEN, secret),
    replace: null
  });
}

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
  it('shows the default choice and no sender, and records the operator with the google provider', async () => {
    const setup = setupOf();
    await expect(alertsViewOf(fixtureOf(setup, '/admin/api/overview', undefined).context)).resolves.toEqual(view());
    expect(setup.senders.alertsStore.read(OPERATOR_EMAIL, false).enabled).toBe(true);
    expect(setup.senders.settingsDatabase.db.prepare('SELECT email FROM alert_recipients').all()).toEqual([
      { email: OPERATOR_EMAIL }
    ]);
  });

  it('shows the sender to every operator, and the choice of the signed-in operator only', async () => {
    const setup = setupOf();
    await connect(setup, OTHER);
    setup.senders.alertsStore.setEnabled(OPERATOR_EMAIL, false);
    const at = setup.senders.alertsClock.now;
    await expect(alertsViewOf(fixtureOf(setup, '/admin/api/overview', undefined).context)).resolves.toEqual(
      view({ available: true, enabled: false, sender: { email: OTHER, at } })
    );
    await expect(
      alertsViewOf(fixtureOf(setup, '/admin/api/overview', undefined, { operator: OTHER }).context)
    ).resolves.toEqual(view({ available: true, email: OTHER, sender: { email: OTHER, at } }));
  });

  it('shows no sender when the sealed token does not open with the client secret', async () => {
    const setup = setupOf();
    await connect(setup, OTHER, 'GOCSPX-old-secret');
    await expect(alertsViewOf(fixtureOf(setup, '/admin/api/overview', undefined).context)).resolves.toEqual(view());
  });

  it('with the access provider: no sender support, and no record of the operator', async () => {
    const setup = setupOf();
    await connect(setup);
    await expect(
      alertsViewOf(fixtureOf(setup, '/admin/api/overview', undefined, { access: true }).context)
    ).resolves.toEqual(view({ senderSupported: false }));
    expect(setup.senders.settingsDatabase.db.prepare('SELECT email FROM alert_recipients').all()).toEqual([]);
  });

  it('is null when the storage does not answer, with one fixed log line', async () => {
    const setup = setupOf();
    setup.senders.alertsError = new Error(`down ${REFRESH_TOKEN}`);
    await expect(alertsViewOf(fixtureOf(setup, '/admin/api/overview', undefined).context)).resolves.toBeNull();
    expect(consoleLines).toEqual(['evm-relay: the alert settings could not be read.']);
  });
});

describe('POST /admin/api/alerts', () => {
  it('turns the alerts of the signed-in operator off and on, and changes no other row', async () => {
    const setup = setupOf();
    setup.senders.alertsStore.recordOperator(OTHER);
    const off = await answer(setAlerts, fixtureOf(setup, '/admin/api/alerts', { enabled: false }));
    expect(off).toEqual({ status: 200, body: { alerts: view({ enabled: false }) } });
    expect(setup.senders.alertsStore.read(OTHER, false).enabled).toBe(true);
    const on = await answer(setAlerts, fixtureOf(setup, '/admin/api/alerts', { enabled: true }));
    expect(on.body).toEqual({ alerts: view() });
    // Not in the change log.
    const page = await setup.senders.settingsStore.auditPage({ limit: 10, before: null });
    expect(page.entries).toEqual([]);
  });

  it('works with the access provider too', async () => {
    const setup = setupOf();
    const result = await answer(setAlerts, fixtureOf(setup, '/admin/api/alerts', { enabled: false }, { access: true }));
    expect(result.body).toEqual({ alerts: view({ enabled: false, senderSupported: false }) });
  });

  it.each([[{}], [{ enabled: 'false' }], [{ enabled: true, email: OTHER }], [{ enabled: null }]])(
    'refuses the body %j with 400 invalid_request',
    async body => {
      const error = await refusal(setAlerts, fixtureOf(setupOf(), '/admin/api/alerts', body));
      expect(error).toMatchObject({ status: 400, code: 'invalid_request' });
    }
  );

  it('answers 503 when the storage does not answer', async () => {
    const setup = setupOf();
    setup.senders.alertsError = new Error('down');
    const error = await refusal(setAlerts, fixtureOf(setup, '/admin/api/alerts', { enabled: false }));
    expect(error).toMatchObject({ status: 503, code: 'service_unavailable' });
    expect(consoleLines).toEqual(['evm-relay: the alert settings could not be stored.']);
  });
});

describe('POST /admin/api/alerts/sender', () => {
  it('removes the sender of any operator, clears the alert state, revokes the token once, and logs the change', async () => {
    const setup = setupOf();
    await connect(setup, OTHER);
    setup.senders.alertsStore.runStore('{}', '{"8453":{"lastAlertAt":1,"lowestRelays":3}}');
    const result = await answer(setAlertsSender, fixtureOf(setup, '/admin/api/alerts/sender', { connected: false }));
    expect(result).toEqual({ status: 200, body: { alerts: view() } });
    expect(setup.senders.alertsStore.runRead()).toEqual({ sender: null, state: '{}' });
    const revokes = setup.google.to(GOOGLE_API.revoke);
    expect(revokes).toHaveLength(1);
    expect(new URLSearchParams(revokes[0]?.body).get('token')).toBe(REFRESH_TOKEN);
    expect(revokes[0]?.init).toMatchObject({ method: 'POST', redirect: 'manual' });
    const page = await setup.senders.settingsStore.auditPage({ limit: 10, before: null });
    expect(page.entries[0]).toMatchObject({
      action: 'alert_sender_disconnected',
      by: OPERATOR_EMAIL,
      chainId: null,
      before: OTHER,
      after: null,
      details: []
    });
    expectNoSecret(JSON.stringify(page));
  });

  it('answers 200 when the revocation fails, and makes no second try', async () => {
    const setup = setupOf();
    await connect(setup);
    setup.google.revokeStatus = 503;
    const result = await answer(setAlertsSender, fixtureOf(setup, '/admin/api/alerts/sender', { connected: false }));
    expect(result.status).toBe(200);
    expect(setup.google.to(GOOGLE_API.revoke)).toHaveLength(1);
    expect(setup.senders.alertsStore.runRead().sender).toBeNull();
  });

  it('removes a sender that does not open, with no revocation', async () => {
    const setup = setupOf();
    await connect(setup, OTHER, 'GOCSPX-old-secret');
    const result = await answer(setAlertsSender, fixtureOf(setup, '/admin/api/alerts/sender', { connected: false }));
    expect(result.status).toBe(200);
    expect(setup.google.requests).toEqual([]);
    expect(setup.senders.alertsStore.runRead().sender).toBeNull();
  });

  it('answers 400 when no sender is connected', async () => {
    const error = await refusal(
      setAlertsSender,
      fixtureOf(setupOf(), '/admin/api/alerts/sender', { connected: false })
    );
    expect(error).toMatchObject({ status: 400, code: 'invalid_request', message: 'No sender is connected.' });
  });

  it.each([[{ connected: true }], [{}], [{ connected: 'false' }], [{ connected: false, email: OTHER }]])(
    'refuses the body %j with 400 invalid_request and removes nothing',
    async body => {
      const setup = setupOf();
      await connect(setup);
      const error = await refusal(setAlertsSender, fixtureOf(setup, '/admin/api/alerts/sender', body));
      expect(error).toMatchObject({ status: 400, code: 'invalid_request' });
      expect(setup.senders.alertsStore.runRead().sender).not.toBeNull();
    }
  );

  it('answers 404 with the access provider', async () => {
    const setup = setupOf();
    await connect(setup);
    const fixture = fixtureOf(setup, '/admin/api/alerts/sender', { connected: false }, { access: true });
    await expect(refusal(setAlertsSender, fixture)).resolves.toMatchObject({ status: 404, code: 'not_found' });
    expect(setup.senders.alertsStore.runRead().sender).not.toBeNull();
  });

  it('answers 503 when the storage does not answer', async () => {
    const setup = setupOf();
    setup.senders.alertsError = new Error('down');
    const error = await refusal(setAlertsSender, fixtureOf(setup, '/admin/api/alerts/sender', { connected: false }));
    expect(error).toMatchObject({ status: 503, code: 'service_unavailable' });
  });
});

describe('POST /admin/api/alerts/test', () => {
  it('sends one test email from the sender to the signed-in operator only', async () => {
    const setup = setupOf();
    await connect(setup, OTHER);
    setup.senders.alertsStore.recordOperator('third@miden.team');
    const result = await answer(testAlert, fixtureOf(setup, '/admin/api/alerts/test', {}));
    expect(result).toEqual({ status: 200, body: { sent: true } });
    // The refresh: the client and the sealed refresh token, to the token endpoint of Google.
    const [refresh] = setup.google.to(GOOGLE_API.token);
    expect(Object.fromEntries(new URLSearchParams(refresh?.body))).toEqual({
      grant_type: 'refresh_token',
      refresh_token: REFRESH_TOKEN,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET
    });
    const [send] = setup.google.to(GOOGLE_API.gmailSend);
    expect(new Headers(send?.init.headers).get('Authorization')).toBe(`Bearer ${ACCESS_TOKEN}`);
    const messages = setup.google.messages();
    expect(messages).toHaveLength(1);
    expect(messages[0]?.to).toEqual([OPERATOR_EMAIL]);
    expect(messages[0]?.headers.get('from')).toBe(OTHER);
    expect(messages[0]?.subject).toBe('EVM relay: test of the low-gas alerts');
    expect(messages[0]?.text).toContain(`${ADMIN_URL}/admin/`);
    expectNoSecret(messages[0]?.text ?? '');
  });

  it(`allows ${ALERT_TEST_LIMIT} tests for each operator in one hour, then answers 429`, async () => {
    const setup = setupOf();
    await connect(setup);
    for (let index = 0; index < ALERT_TEST_LIMIT; index += 1) {
      const result = await answer(testAlert, fixtureOf(setup, '/admin/api/alerts/test', {}));
      expect(result.status).toBe(200);
    }
    const error = await refusal(testAlert, fixtureOf(setup, '/admin/api/alerts/test', {}));
    expect(error).toMatchObject({
      status: 429,
      code: 'rate_limited',
      message: 'Too many test emails. Try again later.',
      extra: { retryAfter: 3600 },
      headers: { 'Retry-After': '3600' }
    });
    expect(setup.google.messages()).toHaveLength(ALERT_TEST_LIMIT);
    // Another operator has its own count.
    const other = await answer(testAlert, fixtureOf(setup, '/admin/api/alerts/test', {}, { operator: OTHER }));
    expect(other.status).toBe(200);
  });

  it('answers 400 with no sender, and with a sender that does not open', async () => {
    const setup = setupOf();
    await expect(refusal(testAlert, fixtureOf(setup, '/admin/api/alerts/test', {}))).resolves.toMatchObject({
      status: 400,
      code: 'invalid_request',
      message: 'No sender is connected.'
    });
    await connect(setup, OTHER, 'GOCSPX-old-secret');
    await expect(refusal(testAlert, fixtureOf(setup, '/admin/api/alerts/test', {}))).resolves.toMatchObject({
      status: 400,
      message: 'No sender is connected.'
    });
    expect(setup.google.requests).toEqual([]);
  });

  it.each([[{ to: OTHER }], [{ enabled: true }]])('refuses the body %j with 400 invalid_request', async body => {
    const setup = setupOf();
    await connect(setup);
    const error = await refusal(testAlert, fixtureOf(setup, '/admin/api/alerts/test', body));
    expect(error).toMatchObject({ status: 400, code: 'invalid_request' });
  });

  it('removes the sender and answers 502 when Google refused the refresh token', async () => {
    const setup = setupOf();
    await connect(setup, OTHER);
    setup.google.token = 'invalid_grant';
    const error = await refusal(testAlert, fixtureOf(setup, '/admin/api/alerts/test', {}));
    expect(error).toMatchObject({ status: 502, code: 'email_failed', message: EMAIL_REFUSED });
    expect(setup.senders.alertsStore.runRead().sender).toBeNull();
    const page = await setup.senders.settingsStore.auditPage({ limit: 10, before: null });
    expect(page.entries[0]).toMatchObject({
      action: 'alert_sender_disconnected',
      by: 'relay',
      before: OTHER,
      after: null,
      details: ['Google refused the permission.']
    });
  });

  it.each<[SendAnswer, string, boolean]>([
    ['unauthorized', EMAIL_REFUSED, true],
    ['forbidden', EMAIL_REFUSED, true],
    ['rate_limited', EMAIL_LIMITED, false],
    ['error', EMAIL_NOT_SENT, false]
  ])('answers the Gmail answer %s with 502 and the fixed message', async (send, message, removed) => {
    const setup = setupOf();
    await connect(setup);
    setup.google.send = send;
    const error = await refusal(testAlert, fixtureOf(setup, '/admin/api/alerts/test', {}));
    expect(error).toMatchObject({ status: 502, code: 'email_failed', message });
    expect(setup.senders.alertsStore.runRead().sender === null).toBe(removed);
  });

  it('answers 502 when the token endpoint fails, and keeps the sender', async () => {
    const setup = setupOf();
    await connect(setup);
    setup.google.token = 'error';
    const error = await refusal(testAlert, fixtureOf(setup, '/admin/api/alerts/test', {}));
    expect(error).toMatchObject({ status: 502, code: 'email_failed', message: EMAIL_NOT_SENT });
    expect(setup.senders.alertsStore.runRead().sender).not.toBeNull();
  });

  it('answers 404 with the access provider, and 503 when the storage does not answer', async () => {
    const setup = setupOf();
    await connect(setup);
    await expect(
      refusal(testAlert, fixtureOf(setup, '/admin/api/alerts/test', {}, { access: true }))
    ).resolves.toMatchObject({ status: 404, code: 'not_found' });
    setup.senders.alertsError = new Error('down');
    await expect(refusal(testAlert, fixtureOf(setup, '/admin/api/alerts/test', {}))).resolves.toMatchObject({
      status: 503,
      code: 'service_unavailable'
    });
    expect(setup.google.requests).toEqual([]);
  });
});
