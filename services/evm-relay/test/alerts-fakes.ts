// Shared helpers of the low-gas alert tests: the `google` provider settings, a fake of the Google endpoints of the
// alerts, and a record of the console. The secrets are distinctive texts, so a test can assert that no answer, log line
// or change log entry holds them.
import { jest } from '@jest/globals';

import type { GmailFetch } from '../src/alerts/gmail';
import { seal } from '../src/alerts/seal';
import { GOOGLE_API, parseAdminAuth, type AdminGoogleAuth } from '../src/config';
import type { Env } from '../src/types';

export const ADMIN_ORIGIN = 'https://relay-admin.test';
export const CLIENT_ID = '123456789012-abcdef.apps.googleusercontent.com';
export const CLIENT_SECRET = 'GOCSPX-alerts-client-secret-c4d2';
export const SESSION_SECRET = '5a'.repeat(32);
export const REFRESH_TOKEN = '1//alerts-refresh-secret-7f3a';
export const ACCESS_TOKEN = 'ya29.alerts-access-secret-91c';
/** The texts that no answer, log line or change log entry may hold. */
export const SECRET_TEXTS = [CLIENT_SECRET, REFRESH_TOKEN, ACCESS_TOKEN, SESSION_SECRET];

export const GOOGLE_VARS: Env = {
  GOOGLE_CLIENT_ID: CLIENT_ID,
  GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
  ADMIN_SESSION_SECRET: SESSION_SECRET,
  ADMIN_ORIGIN,
  ADMIN_EMAIL_DOMAIN: 'miden.team'
};

/** The `google` provider settings of GOOGLE_VARS with `vars` on top. */
export function googleAuth(vars: Env = {}): AdminGoogleAuth {
  const auth = parseAdminAuth({ ...GOOGLE_VARS, ...vars });
  if (auth?.provider !== 'google') throw new Error('Not the google provider.');
  return auth;
}

/** The sealed refresh token, as the store keeps it. */
export function sealedToken(token: string = REFRESH_TOKEN, secret: string = CLIENT_SECRET): Promise<string> {
  return seal(secret, token);
}

export type TokenAnswer = 'ok' | 'invalid_grant' | 'error';
export type SendAnswer = 'ok' | 'unauthorized' | 'forbidden' | 'rate_limited' | 'error';

/** One request to a fake Google endpoint. */
export interface GoogleRequest {
  url: string;
  init: RequestInit;
  /** The body as text. */
  body: string;
}

/** A sent message, decoded from the `raw` of the send request. */
export interface SentMessage {
  headers: Map<string, string>;
  to: string[];
  subject: string;
  text: string;
}

/** The body of a request as text. */
function bodyText(init: RequestInit): string {
  return typeof init.body === 'string' ? init.body : '';
}

/** The text of a base64 MIME body. */
function decodeBody(body: string): string {
  return Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8');
}

/** The headers, the recipients, the subject and the body text of an RFC 5322 message of `mimeMessage`. */
export function decodeMessage(raw: string): SentMessage {
  const message = Buffer.from(raw, 'base64url').toString('utf8');
  const split = message.indexOf('\r\n\r\n');
  const head = message.slice(0, split).replace(/\r\n /g, ' ');
  const headers = new Map<string, string>();
  for (const line of head.split('\r\n')) {
    const colon = line.indexOf(':');
    headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
  }
  const to = (headers.get('to') ?? '').split(',').map(address => address.trim());
  const text = decodeBody(message.slice(split + 4)).replace(/\r\n/g, '\n');
  return { headers, to, subject: headers.get('subject') ?? '', text };
}

/** A fake of the Google endpoints of the alerts: the token refresh, the Gmail send and the revocation. */
export class FakeGoogle {
  readonly requests: GoogleRequest[] = [];
  token: TokenAnswer = 'ok';
  send: SendAnswer = 'ok';
  revokeStatus = 200;
  /** When not null, every request waits for this promise first. */
  gate: Promise<void> | null = null;

  constructor(private readonly endpoints = GOOGLE_API) {}

  readonly fetch: GmailFetch = async (url, init) => {
    this.requests.push({ url, init, body: bodyText(init) });
    if (this.gate !== null) await this.gate;
    switch (url) {
      case this.endpoints.token:
        return this.tokenAnswer();
      case this.endpoints.gmailSend:
        return this.sendAnswer();
      case this.endpoints.revoke:
        return new Response(null, { status: this.revokeStatus });
      default:
        throw new Error(`The fake Google has no endpoint ${url}.`);
    }
  };

  /** The requests to one endpoint. */
  to(url: string): GoogleRequest[] {
    return this.requests.filter(request => request.url === url);
  }

  /** The decoded messages of the Gmail send requests. */
  messages(): SentMessage[] {
    return this.to(this.endpoints.gmailSend).map(request => {
      const parsed: unknown = JSON.parse(request.body);
      if (typeof parsed !== 'object' || parsed === null || !('raw' in parsed) || typeof parsed.raw !== 'string') {
        throw new Error('The send request has no raw message.');
      }
      return decodeMessage(parsed.raw);
    });
  }

  private tokenAnswer(): Response {
    switch (this.token) {
      case 'ok':
        return Response.json({ access_token: ACCESS_TOKEN, expires_in: 3599, token_type: 'Bearer' });
      case 'invalid_grant':
        return Response.json({ error: 'invalid_grant', error_description: 'Token has been revoked.' }, { status: 400 });
      case 'error':
        return Response.json({ error: 'internal' }, { status: 500 });
    }
  }

  private sendAnswer(): Response {
    switch (this.send) {
      case 'ok':
        return Response.json({ id: 'message-1', threadId: 'message-1', labelIds: ['SENT'] });
      case 'unauthorized':
        return Response.json({ error: { code: 401, status: 'UNAUTHENTICATED' } }, { status: 401 });
      case 'forbidden':
        return Response.json(
          { error: { code: 403, status: 'PERMISSION_DENIED', errors: [{ reason: 'insufficientPermissions' }] } },
          { status: 403 }
        );
      case 'rate_limited':
        return Response.json({ error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }, { status: 429 });
      case 'error':
        return Response.json({ error: { code: 500 } }, { status: 500 });
    }
  }
}

/** Every console line of the running test. `captureConsole` clears it. */
export const consoleLines: string[] = [];

/** Record every console line of the test, and keep it off the test output. Call it in `beforeEach`. */
export function captureConsole(): void {
  consoleLines.length = 0;
  const record = (...args: unknown[]): void => {
    consoleLines.push(args.map(String).join(' '));
  };
  jest.spyOn(console, 'log').mockImplementation(record);
  jest.spyOn(console, 'info').mockImplementation(record);
  jest.spyOn(console, 'warn').mockImplementation(record);
  jest.spyOn(console, 'error').mockImplementation(record);
}

/** Fail the test when a text of `texts` is in `value`. */
export function expectNoSecret(value: string, texts: readonly string[] = SECRET_TEXTS): void {
  for (const text of texts) {
    if (value.includes(text)) throw new Error(`A secret text is in the value: ${text.slice(0, 6)}…`);
  }
}
