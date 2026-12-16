// The connection of the alert sender, for the `google` provider only. An operator with a session connects the Google
// account of the session with the send-only Gmail scope, so the Worker can send the low-gas alerts as that account.
//
// GET /admin/auth/sender/login  Needs a session. Make state, nonce and the PKCE verifier, keep them with the email of
//                               the session in the signed sender cookie (session.ts), and redirect to Google with the
//                               Gmail scope, `access_type=offline` and `prompt=consent`, so Google gives a refresh token.
// GET /admin/auth/callback      The same callback as the sign-in (no other redirect URI can be added). The gate sends
//                               it here only when the sender cookie holds the `state` of the query (`senderFlowOf`).
//
// The callback checks the session, the ID token (each check of the sign-in), that the Google account is the account of
// the session, and that Google granted the Gmail scope with a refresh token. Then it seals the refresh token with the
// client secret (src/alerts/seal.ts) and stores it. Every answer is a redirect to `/admin/?sender=<code>#configuration`
// (SenderReturnCode) that removes the sender cookie. The session cookie never changes here. No answer and no log line
// holds a code, a token or an email.
import { GMAIL_SEND_SCOPE } from '../alerts/gmail';
import { seal } from '../alerts/seal';
import { openSender } from '../alerts/sender';
import type { AlertStoreClient } from '../alerts/store';
import type { AdminGoogleAuth } from '../config';
import type { Operator, SenderReturnCode } from './contract';
import { sameText } from './encoding';
import {
  codeChallenge,
  exchangeCode,
  MAX_CODE_LENGTH,
  oneParam,
  randomValue,
  redirect,
  verifyIdToken,
  type GoogleDeps
} from './google';
import { clearCookie, readSenderFlow, readSession, senderCookie, type SenderFlowValues } from './session';

/** The scopes of the sender connection: the identity, the email, and the send-only Gmail scope. */
export const SENDER_SCOPES = `openid email ${GMAIL_SEND_SCOPE}`;

/** The dependencies of the flow: those of the sign-in, and the alert storage. */
export interface SenderFlowDeps extends GoogleDeps {
  alerts: AlertStoreClient;
}

/** The redirect back to the page with the result code. */
function back(code: SenderReturnCode, cookies: readonly string[] = []): Response {
  return redirect(`/admin/?sender=${code}#configuration`, cookies);
}

/**
 * True when another operator is the sender: a stored sender whose token opens with the client secret and whose email
 * is not `email`. A stored sender that does not open can be replaced.
 */
async function otherSender(alerts: AlertStoreClient, auth: AdminGoogleAuth, email: string): Promise<boolean> {
  const record = await alerts.read(email, false);
  const opened = await openSender(record.sender, auth.clientSecret);
  return opened !== null && opened.email !== email;
}

/** GET /admin/auth/sender/login: start a sender connection for the operator of the session. */
export async function senderLogin(auth: AdminGoogleAuth, operator: Operator, deps: SenderFlowDeps): Promise<Response> {
  try {
    if (await otherSender(deps.alerts, auth, operator.email)) return back('failed');
  } catch {
    console.error('evm-relay: the alert sender could not be read for a sender connection.');
    return back('failed');
  }
  const values: SenderFlowValues = {
    state: randomValue(deps.random),
    nonce: randomValue(deps.random),
    verifier: randomValue(deps.random),
    email: operator.email
  };
  const query = new URLSearchParams({
    client_id: auth.clientId,
    redirect_uri: auth.redirectUri,
    response_type: 'code',
    scope: SENDER_SCOPES,
    state: values.state,
    nonce: values.nonce,
    code_challenge: await codeChallenge(values.verifier),
    code_challenge_method: 'S256',
    // A refresh token: Google gives one only with offline access, and again on each connection only with consent.
    access_type: 'offline',
    prompt: 'consent',
    // The answer's `scope` then names only the scopes of this request, so the Gmail check reads this consent only.
    include_granted_scopes: 'false',
    login_hint: operator.email,
    hd: auth.emailDomain
  });
  return redirect(`${auth.oidc.authorize}?${query.toString()}`, [await senderCookie(auth, values, deps.now())]);
}

/**
 * The values of the sender cookie when the callback belongs to a sender connection: the cookie is valid and holds the
 * `state` of the query. Null for every other callback, which the sign-in then handles. A sign-in cookie never matches:
 * the two cookies have other names and other HMAC labels.
 */
export async function senderFlowOf(
  request: Request,
  url: URL,
  auth: AdminGoogleAuth,
  nowMs: number
): Promise<SenderFlowValues | null> {
  const state = oneParam(url, 'state');
  if (state === null) return null;
  const flow = await readSenderFlow(request, auth, nowMs);
  return flow !== null && sameText(state, flow.state) ? flow : null;
}

/** True when the space-separated scopes name the Gmail send scope. */
function grantsGmailSend(scope: string | null): boolean {
  return scope !== null && scope.split(' ').includes(GMAIL_SEND_SCOPE);
}

/** The result of the callback, before the redirect. */
async function connect(
  request: Request,
  url: URL,
  auth: AdminGoogleAuth,
  flow: SenderFlowValues,
  deps: SenderFlowDeps
): Promise<SenderReturnCode> {
  if (url.searchParams.has('error')) return oneParam(url, 'error') === 'access_denied' ? 'denied' : 'failed';
  const session = await readSession(request, auth, deps.now());
  if (session === null || session.email !== flow.email) return 'failed';
  const code = oneParam(url, 'code');
  if (code === null || code.length > MAX_CODE_LENGTH) return 'failed';
  const answer = await exchangeCode(code, flow, auth, deps);
  if (answer === null) return 'failed';
  const identity = await verifyIdToken(answer.idToken, auth, flow.nonce, deps.keys, deps.now());
  if (!identity.ok) {
    // `domain`: an account that is not of the Workspace domain, or with no verified email: not the session's account.
    return identity.error === 'domain' ? 'mismatch' : 'failed';
  }
  if (identity.email !== session.email) return 'mismatch';
  if (answer.refreshToken === null || !grantsGmailSend(answer.scope)) return 'denied';
  const record = await deps.alerts.read(session.email, false);
  const opened = await openSender(record.sender, auth.clientSecret);
  if (opened !== null && opened.email !== session.email) return 'failed';
  const replace = record.sender !== null && opened === null ? record.sender.sealedToken : null;
  const sealedToken = await seal(auth.clientSecret, answer.refreshToken);
  const result = await deps.alerts.connectSender({ email: session.email, sealedToken, replace });
  return result === 'ok' ? 'connected' : 'failed';
}

/** GET /admin/auth/callback of a sender connection. Each answer removes the sender cookie. */
export async function senderCallback(
  request: Request,
  url: URL,
  auth: AdminGoogleAuth,
  flow: SenderFlowValues,
  deps: SenderFlowDeps
): Promise<Response> {
  let code: SenderReturnCode;
  try {
    code = await connect(request, url, auth, flow, deps);
  } catch {
    // A fixed text only: never a token or an email.
    console.error('evm-relay: a sender connection failed.');
    code = 'failed';
  }
  return back(code, [clearCookie(auth, 'sender')]);
}
