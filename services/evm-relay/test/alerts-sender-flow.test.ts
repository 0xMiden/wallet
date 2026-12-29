/**
 * @jest-environment node
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createHash } from 'node:crypto';

import {
  ADMIN_ORIGIN,
  CLIENT_ID,
  CLIENT_SECRET,
  NOW,
  OPERATOR,
  base64Url,
  cookiePair,
  googleFixture,
  send as sendRequest,
  sessionPair,
  signJwt,
  signingKey,
  type GoogleFixture,
  type SigningKey
} from './admin-auth-fakes';
import { REFRESH_TOKEN, captureConsole, consoleLines, expectNoSecret, sealedToken } from './alerts-fakes';
import { SENDER_SCOPES } from '../src/admin/sender-flow';
import { SENDER_COOKIE, SESSION_COOKIE, SIGNIN_COOKIE } from '../src/admin/session';
import { GMAIL_SEND_SCOPE } from '../src/alerts/gmail';
import { openSender } from '../src/alerts/sender';
import { GOOGLE_OIDC } from '../src/config';

const OTHER = 'other@miden.team';

let key: SigningKey;

beforeAll(async () => {
  key = await signingKey();
});

/** What the token endpoint gives: the nonce of the last start, and what a case replaces in the default answer. */
interface TokenAnswer {
  nonce: string;
  claims: Record<string, unknown>;
  /** An undefined field is not in the answer. */
  fields: Record<string, unknown>;
}

interface Fixture extends GoogleFixture {
  answer: TokenAnswer;
}

function fixture(): Fixture {
  const value = googleFixture({}, [key]);
  const answer: TokenAnswer = { nonce: '', claims: {}, fields: {} };
  value.token.answer = async () => {
    const claims = {
      iss: 'https://accounts.google.com',
      azp: CLIENT_ID,
      aud: CLIENT_ID,
      sub: '110169484474386276334',
      hd: 'miden.team',
      email: OPERATOR,
      email_verified: true,
      iat: NOW - 5,
      exp: NOW + 3600,
      nonce: answer.nonce,
      ...answer.claims
    };
    return Response.json({
      access_token: 'ya29.flow-access-token',
      expires_in: 3599,
      token_type: 'Bearer',
      id_token: await signJwt(key, claims),
      refresh_token: REFRESH_TOKEN,
      scope: SENDER_SCOPES,
      ...answer.fields
    });
  };
  return { ...value, answer };
}

/** GET a path of the dashboard with the cookies. */
const send = (value: Fixture, path: string, ...cookies: string[]): Promise<Response> =>
  sendRequest(value, path, { cookie: cookies.join('; ') });

const LOGIN = '/admin/auth/login';
const SENDER_LOGIN = '/admin/auth/sender/login';
const CODE = '4/0Adeu5BW-sender-code';

interface Started {
  response: Response;
  location: URL;
  /** The `name=value` of the cookie of the flow. */
  cookie: string;
  /** The path of the callback with the state of the flow and a code. */
  callback: string;
}

/** Start a sign-in or a sender connection. The token endpoint then answers for the nonce of this flow. */
async function start(value: Fixture, path: string, ...cookies: string[]): Promise<Started> {
  const response = await send(value, path, ...cookies);
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get('Location') ?? '');
  value.answer.nonce = location.searchParams.get('nonce') ?? '';
  const cookie = cookiePair(response.headers.getSetCookie()[0] ?? '');
  const callback = `/admin/auth/callback?state=${location.searchParams.get('state')}&code=${encodeURIComponent(CODE)}`;
  return { response, location, cookie, callback };
}

/** Start and finish a sender connection with the session of the operator. */
async function connect(value: Fixture): Promise<Response> {
  const session = await sessionPair();
  const flow = await start(value, SENDER_LOGIN, session);
  return send(value, flow.callback, session, flow.cookie);
}

const alertsStoreOf = (value: Fixture) => value.harness.senders.alertsStore;
const senderOf = (value: Fixture) => alertsStoreOf(value).runRead().sender;

async function connectOther(value: Fixture): Promise<void> {
  alertsStoreOf(value).connectSender({ email: OTHER, sealedToken: await sealedToken(), replace: null });
}

/** Expect the redirect back to the page with the code, with the flow cookie removed and no other cookie. */
function expectBack(response: Response, code: string): void {
  expect(response.status).toBe(302);
  expect(response.headers.get('Location')).toBe(`/admin/?sender=${code}#configuration`);
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  expect(response.headers.getSetCookie()).toEqual([
    `${SENDER_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`
  ]);
}

/** Expect a failed sign-in: no session cookie. */
function expectSigninRefused(response: Response): void {
  expect(response.headers.get('Location')).toBe('/admin/signin?error=state');
  expect(response.headers.getSetCookie().some(item => item.startsWith(`${SESSION_COOKIE}=`))).toBe(false);
}

beforeEach(() => captureConsole());

afterEach(() => {
  expectNoSecret(consoleLines.join('\n'));
  jest.restoreAllMocks();
});

describe('GET /admin/auth/sender/login', () => {
  it('redirects to Google with the Gmail send scope, offline access and consent, and sets the flow cookie', async () => {
    const { response, location } = await start(fixture(), SENDER_LOGIN, await sessionPair());
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(`${location.origin}${location.pathname}`).toBe(GOOGLE_OIDC.authorize);
    const verifier = base64Url(new Uint8Array(32).fill(3));
    expect(Object.fromEntries(location.searchParams)).toEqual({
      client_id: CLIENT_ID,
      redirect_uri: `${ADMIN_ORIGIN}/admin/auth/callback`,
      response_type: 'code',
      scope: `openid email ${GMAIL_SEND_SCOPE}`,
      state: base64Url(new Uint8Array(32).fill(1)),
      nonce: base64Url(new Uint8Array(32).fill(2)),
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'false',
      login_hint: OPERATOR,
      hd: 'miden.team'
    });
    const [cookie, ...others] = response.headers.getSetCookie();
    expect(others).toEqual([]);
    expect(cookie).toMatch(new RegExp(`^${SENDER_COOKIE}=[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+; `));
    expect(cookie).toContain('; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600');
  });

  it('starts no flow when another operator is the sender', async () => {
    const value = fixture();
    await connectOther(value);
    const response = await send(value, SENDER_LOGIN, await sessionPair());
    expect(response.headers.get('Location')).toBe('/admin/?sender=failed#configuration');
    expect(response.headers.getSetCookie()).toEqual([]);
  });
});

describe('GET /admin/auth/callback of a sender connection', () => {
  it('stores the sealed refresh token, writes the change log, and keeps the session cookie', async () => {
    const value = fixture();
    // expectBack also checks that the answer sets no session cookie.
    expectBack(await connect(value), 'connected');
    // The code exchange: the verifier of the flow and the client secret, to the token endpoint of Google.
    expect(value.token.requests).toHaveLength(1);
    expect(value.token.requests[0]?.url).toBe(GOOGLE_OIDC.token);
    expect(Object.fromEntries(new URLSearchParams(String(value.token.requests[0]?.init.body)))).toEqual({
      grant_type: 'authorization_code',
      code: CODE,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      redirect_uri: `${ADMIN_ORIGIN}/admin/auth/callback`,
      code_verifier: base64Url(new Uint8Array(32).fill(3))
    });
    const stored = senderOf(value);
    expect(stored?.sealedToken).not.toContain(REFRESH_TOKEN);
    await expect(openSender(stored, CLIENT_SECRET)).resolves.toMatchObject({
      email: OPERATOR,
      refreshToken: REFRESH_TOKEN
    });
    const page = await value.harness.senders.settingsStore.auditPage({ limit: 5, before: null });
    expect(page.entries.map(entry => [entry.action, entry.by, entry.before, entry.after])).toEqual([
      ['alert_sender_connected', OPERATOR, null, OPERATOR]
    ]);
    expectNoSecret(JSON.stringify(page));
  });

  it('answers failed when another operator connected after the start', async () => {
    const value = fixture();
    const session = await sessionPair();
    const flow = await start(value, SENDER_LOGIN, session);
    await connectOther(value);
    expectBack(await send(value, flow.callback, session, flow.cookie), 'failed');
    expect(senderOf(value)?.email).toBe(OTHER);
  });

  it('answers mismatch when the Google account is not the account of the session', async () => {
    const value = fixture();
    value.answer.claims = { email: 'someone@miden.team' };
    expectBack(await connect(value), 'mismatch');
    value.answer.claims = { hd: undefined, email: 'operator@gmail.com' };
    expectBack(await connect(value), 'mismatch');
    expect(senderOf(value)).toBeNull();
  });

  it('answers denied when Google did not grant the Gmail scope or gave no refresh token', async () => {
    const value = fixture();
    for (const fields of [{ scope: 'openid email' }, { scope: undefined }, { refresh_token: undefined }]) {
      value.answer.fields = fields;
      expectBack(await connect(value), 'denied');
    }
    expect(senderOf(value)).toBeNull();
  });

  it('answers failed for an ended session and for the session of another operator', async () => {
    const value = fixture();
    const flow = await start(value, SENDER_LOGIN, await sessionPair());
    expectBack(await send(value, flow.callback, flow.cookie), 'failed');
    expectBack(await send(value, flow.callback, await sessionPair(OTHER), flow.cookie), 'failed');
    expect(value.token.requests).toEqual([]);
    expect(senderOf(value)).toBeNull();
  });

  it('answers failed when the storage fails, and logs no secret', async () => {
    const value = fixture();
    const session = await sessionPair();
    const flow = await start(value, SENDER_LOGIN, session);
    value.harness.senders.alertsError = new Error(`storage down ${REFRESH_TOKEN}`);
    expectBack(await send(value, flow.callback, session, flow.cookie), 'failed');
    expect(consoleLines).toEqual(['evm-relay: a sender connection failed.']);
  });

  it('never completes a sender connection with the state of a sign-in', async () => {
    const value = fixture();
    const session = await sessionPair();
    const flow = await start(value, SENDER_LOGIN, session);
    const signin = await start(value, LOGIN);
    // The state of the sign-in with both cookies: it is a sign-in, never a sender connection.
    const response = await send(value, signin.callback, session, flow.cookie, signin.cookie);
    expect(response.headers.get('Location')).toBe('/admin/');
    // The state of the sign-in with the flow cookie only: a failed sign-in.
    expectSigninRefused(await send(value, signin.callback, session, flow.cookie));
    expect(senderOf(value)).toBeNull();
  });

  it('never completes a sign-in with the state of a sender connection', async () => {
    const value = fixture();
    const session = await sessionPair();
    const signin = await start(value, LOGIN);
    const flow = await start(value, SENDER_LOGIN, session);
    // The state of the sender connection with the sign-in cookie only.
    expectSigninRefused(await send(value, flow.callback, signin.cookie));
    // The cookie of the sender connection under the name of the sign-in cookie: its HMAC label and its fields differ.
    const asSignin = flow.cookie.replace(`${SENDER_COOKIE}=`, `${SIGNIN_COOKIE}=`);
    expectSigninRefused(await send(value, flow.callback, asSignin));
    // The reverse: a sign-in cookie under the name of the flow cookie starts no sender connection.
    const asFlow = signin.cookie.replace(`${SIGNIN_COOKIE}=`, `${SENDER_COOKIE}=`);
    expectSigninRefused(await send(value, signin.callback, session, asFlow));
    expect(value.token.requests).toEqual([]);
    expect(senderOf(value)).toBeNull();
  });
});

describe('sign-in records the operator for the alerts', () => {
  it('adds the operator of a new session, and a storage failure does not stop the sign-in', async () => {
    const value = fixture();
    const signin = await start(value, LOGIN);
    const response = await send(value, signin.callback, signin.cookie);
    expect(response.headers.get('Location')).toBe('/admin/');
    expect(value.harness.senders.settingsDatabase.run('SELECT email, enabled FROM alert_recipients')).toEqual([
      { email: OPERATOR, enabled: 1 }
    ]);

    const failing = fixture();
    failing.harness.senders.alertsError = new Error('down');
    const again = await start(failing, LOGIN);
    const answer = await send(failing, again.callback, again.cookie);
    expect(answer.headers.get('Location')).toBe('/admin/');
    expect(answer.headers.getSetCookie().some(item => item.startsWith(`${SESSION_COOKIE}=`))).toBe(true);
    expect(consoleLines).toEqual(['evm-relay: the operator of a new session could not be recorded for the alerts.']);
  });
});
