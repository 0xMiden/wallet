// The low-gas email alerts of the dashboard (src/alerts/):
//
// - the `alerts` field of GET /admin/api/overview (`alertsViewOf`): the choice of the signed-in operator and the sender.
// - POST /admin/api/alerts         { enabled }           The choice of the signed-in operator only. Not in the change log.
// - POST /admin/api/alerts/sender  { connected: false }  Remove the sender (any operator), then revoke its token once.
// - POST /admin/api/alerts/test    {}                    One test email from the sender to the signed-in operator.
//
// The sender and the test are for the `google` provider only: with the `access` provider both routes answer `404`.
// A storage failure is `503 service_unavailable`. No answer, log line or change log entry holds a token or the client
// secret.
import { accessTokenOf, mimeMessage, revokeToken, sendEmail } from '../../alerts/gmail';
import { testEmail } from '../../alerts/message';
import { ALERT_THRESHOLD_RELAYS } from '../../alerts/rule';
import { dashboardUrlOf, openSender, removeRefusedSender } from '../../alerts/sender';
import type { AlertsRecord, AlertTestStart, SenderRemovalResult } from '../../alerts/store';
import { googleApiEndpoints, type AdminGoogleAuth } from '../../config';
import { ApiError, invalidRequest, notFound } from '../../errors';
import { json, readJson } from '../../http';
import { fail, shape } from '../../parse';
import { parsed } from '../../routes/relay';
import type {
  AdminContext,
  AdminHandler,
  AlertsRequest,
  AlertsResponse,
  AlertsSender,
  AlertsTestResponse,
  AlertsView
} from '../contract';

const storageFailure = (): ApiError => new ApiError(503, 'service_unavailable', 'The service is not available.');
const noSender = (): ApiError => invalidRequest('No sender is connected.');

/** The fixed messages of `502 email_failed`. */
export const EMAIL_REFUSED = "Google refused the sender's permission. Connect the account again.";
export const EMAIL_LIMITED = 'Google limits the sender now. Try again later.';
export const EMAIL_NOT_SENT = 'The email was not sent.';

const emailFailed = (message: string): ApiError => new ApiError(502, 'email_failed', message);

/** The sender for the page: only a sender whose token opens with the client secret of the `google` provider. */
async function senderOf(context: AdminContext, record: AlertsRecord): Promise<AlertsSender | null> {
  if (context.google === null) return null;
  const opened = await openSender(record.sender, context.google.clientSecret);
  return opened === null ? null : { email: opened.email, at: opened.at };
}

/** The alerts view of the signed-in operator from a record of the storage. */
async function viewOf(context: AdminContext, record: AlertsRecord): Promise<AlertsView> {
  const sender = await senderOf(context, record);
  return {
    available: sender !== null,
    enabled: record.enabled,
    thresholdRelays: ALERT_THRESHOLD_RELAYS,
    email: context.operator.email,
    sender,
    senderSupported: context.google !== null
  };
}

/**
 * The alerts view of the overview, or null when the storage does not answer. It never throws. With the `google`
 * provider the read also records the operator, at most once a day (`last_seen`).
 */
export async function alertsViewOf(context: AdminContext): Promise<AlertsView | null> {
  try {
    return await viewOf(context, await context.alerts.read(context.operator.email, context.google !== null));
  } catch {
    // A fixed text only.
    console.error('evm-relay: the alert settings could not be read.');
    return null;
  }
}

/** Run a storage call; a failure is `503 service_unavailable` with one fixed log line. */
async function stored<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch {
    console.error('evm-relay: the alert settings could not be stored.');
    throw storageFailure();
  }
}

/** The settings of the `google` provider, else `404 not_found`: the sender routes do not exist with `access`. */
function googleOf(context: AdminContext): AdminGoogleAuth {
  if (context.google === null) throw notFound();
  return context.google;
}

function parseAlertsRequest(body: Record<string, unknown>): AlertsRequest {
  const { enabled } = shape(body, 'body', ['enabled']);
  if (typeof enabled !== 'boolean') fail('enabled', 'must be true or false');
  return { enabled };
}

/** POST /admin/api/alerts: turn the alerts of the signed-in operator on or off. */
export const setAlerts: AdminHandler = async context => {
  const body = await readJson(context.request);
  const request = parsed(() => parseAlertsRequest(body));
  const record = await stored(() => context.alerts.setEnabled(context.operator.email, request.enabled));
  const answer: AlertsResponse = { alerts: await viewOf(context, record) };
  return json(answer);
};

function parseSenderRequest(body: Record<string, unknown>): void {
  const { connected } = shape(body, 'body', ['connected']);
  // A sender is connected only through GET /admin/auth/sender/login.
  if (connected !== false) fail('connected', 'must be false');
}

/** POST /admin/api/alerts/sender: remove the sender, then ask Google one time to revoke its token. */
export const setAlertsSender: AdminHandler = async context => {
  const auth = googleOf(context);
  const body = await readJson(context.request);
  parsed(() => parseSenderRequest(body));
  const result: SenderRemovalResult = await stored(() =>
    context.alerts.disconnectSender({ by: context.operator.email, details: [], onlyToken: null })
  );
  if (result.removed === null) throw noSender();
  const opened = await openSender(result.removed, auth.clientSecret);
  if (opened !== null) {
    // One try. A failure leaves the token valid at Google, but the Worker no longer has it.
    await revokeToken({ token: opened.refreshToken, fetch: context.googleFetch, url: googleApiEndpoints(auth).revoke });
  }
  const answer: AlertsResponse = { alerts: await viewOf(context, result.record) };
  return json(answer);
};

/** POST /admin/api/alerts/test: one test email from the sender to the signed-in operator. */
export const testAlert: AdminHandler = async context => {
  const auth = googleOf(context);
  const body = await readJson(context.request);
  parsed(() => shape(body, 'body', []));
  const start: AlertTestStart = await stored(() => context.alerts.testStart(context.operator.email));
  switch (start.status) {
    case 'no_sender':
      throw noSender();
    case 'limited': {
      const seconds = Math.ceil(start.retryAfterMs / 1000);
      throw new ApiError(
        429,
        'rate_limited',
        'Too many test emails. Try again later.',
        { retryAfter: seconds },
        { 'Retry-After': String(seconds) }
      );
    }
    case 'ok':
      break;
  }
  const sender = await openSender(start.sender, auth.clientSecret);
  if (sender === null) throw noSender();
  const endpoints = googleApiEndpoints(auth);
  const token = await accessTokenOf({
    clientId: auth.clientId,
    clientSecret: auth.clientSecret,
    refreshToken: sender.refreshToken,
    fetch: context.googleFetch,
    url: endpoints.token
  });
  if (!token.ok) {
    switch (token.reason) {
      case 'revoked':
        await removeRefusedSender(context.alerts, sender.sealedToken);
        throw emailFailed(EMAIL_REFUSED);
      case 'failed':
        throw emailFailed(EMAIL_NOT_SENT);
    }
  }
  const email = testEmail({ dashboardUrl: dashboardUrlOf(auth), to: context.operator.email });
  let message: string;
  try {
    message = mimeMessage({ from: sender.email, to: [context.operator.email], ...email });
  } catch {
    console.error('evm-relay: the test email could not be made.');
    throw emailFailed(EMAIL_NOT_SENT);
  }
  const sent = await sendEmail({
    accessToken: token.accessToken,
    message,
    fetch: context.googleFetch,
    url: endpoints.gmailSend
  });
  if (!sent.ok) {
    switch (sent.reason) {
      case 'unauthorized':
        await removeRefusedSender(context.alerts, sender.sealedToken);
        throw emailFailed(EMAIL_REFUSED);
      case 'rate_limited':
        throw emailFailed(EMAIL_LIMITED);
      case 'failed':
        throw emailFailed(EMAIL_NOT_SENT);
    }
  }
  const answer: AlertsTestResponse = { sent: true };
  return json(answer);
};
