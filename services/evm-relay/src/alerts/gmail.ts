// The Gmail sender of the low-gas alerts. The Worker sends as one operator who connected a Google account with the
// send-only scope (GMAIL_SEND_SCOPE). The Worker keeps the refresh token of that operator, sealed (seal.ts).
//
// - `accessTokenOf` changes the refresh token for an access token at the Google token endpoint.
// - `sendEmail` sends one RFC 5322 message through the Gmail API.
// - `revokeToken` asks Google to revoke a refresh token.
// - `mimeMessage` makes that message. It refuses each value that can add a header.
//
// The network functions give a tagged result and do not throw. Each request has a time limit and `redirect: 'manual'`,
// so the Worker never sends a secret to another host: a redirect answer is not followed and counts as a failure. The
// Workers runtime refuses `redirect: 'error'` with a TypeError, so that value cannot be used here. No function logs a
// token or a response body, and no result holds
// a response body. A log line holds only a status or an error name. Each network function takes an optional `url`: the
// Worker gives the endpoints of the local stand-in of Google only when `googleApiEndpoints` (config.ts) allows it, and
// that is only on a loopback dashboard origin with a loopback GOOGLE_OIDC_BASE. Else the URL is the constant of Google.
import { hasControlCharacter, isRecord } from './text';
import { base64UrlEncode } from '../admin/encoding';

/** The OAuth scope of the sender: send email only. It cannot read the mailbox. */
export const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GMAIL_SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';
/** The token revocation endpoint of Google. */
export const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
/** The default time limit of each request, in milliseconds. */
export const GMAIL_TIMEOUT_MS = 10_000;
/** The time limit of a revocation, in milliseconds. */
export const REVOKE_TIMEOUT_MS = 5_000;
/** The highest number of recipients of one message. */
export const MAX_RECIPIENTS = 50;
/** The longest email address, in characters (RFC 5321, section 4.5.3.1.3, less the angle brackets). */
export const MAX_ADDRESS_LENGTH = 254;
/** The longest subject, in characters. */
export const MAX_SUBJECT_LENGTH = 255;
/** The longest body text, in UTF-8 bytes. */
export const MAX_BODY_BYTES = 256 * 1024;

/** The fetch of the Google endpoints. The Worker gives the global fetch; the tests give a fake one. */
export type GmailFetch = (url: string, init: RequestInit) => Promise<Response>;

export type AccessTokenResult = { ok: true; accessToken: string } | { ok: false; reason: 'revoked' | 'failed' };
export type SendResult = { ok: true } | { ok: false; reason: 'unauthorized' | 'rate_limited' | 'failed' };

/** The longest answer that the Worker reads from a Google endpoint. */
const MAX_ANSWER = 64 * 1024;
/** The longest access token that the Worker accepts. A Google access token is about 200 characters. */
const MAX_ACCESS_TOKEN = 4096;
/** Visible ASCII only: a token with a space or a control character cannot go into a header. */
const TOKEN_CHARACTERS = /^[\x21-\x7e]+$/;
/** The Gmail error reasons of a 403 answer that are a rate limit or a quota, not a missing permission. */
const RATE_LIMIT_REASONS: ReadonlySet<string> = new Set([
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'dailyLimitExceeded',
  'quotaExceeded'
]);

const FAILED: { ok: false; reason: 'failed' } = { ok: false, reason: 'failed' };

/** True for an access token that can go into an Authorization header. */
function isAccessToken(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_ACCESS_TOKEN && TOKEN_CHARACTERS.test(value);
}

/**
 * The error name only, for a log line, for example TimeoutError. An error message can hold a value of the request. A
 * DOMException (the reason of a time-out) is not always an Error, so the check reads the `name` field.
 */
function errorName(error: unknown): string {
  if (typeof error !== 'object' || error === null || !('name' in error)) return 'unknown';
  const { name } = error;
  return typeof name === 'string' && /^[A-Za-z]{1,40}$/.test(name) ? name : 'unknown';
}

/** The JSON of an answer, or null when the body is too long or is not JSON. It never throws. */
async function answerJson(response: Response): Promise<unknown> {
  try {
    const text = await response.text();
    if (text.length > MAX_ANSWER) return null;
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return null;
  }
}

/** Cancel the body of an answer that the Worker does not read. It never throws. */
async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Nothing to do: the body is not used.
  }
}

/**
 * Get an access token for the refresh token. `revoked`: Google answered `invalid_grant`, so the operator removed the
 * permission or the refresh token is no longer valid; the caller must remove the sender. `failed`: each other failure,
 * which a later run can try again.
 */
export async function accessTokenOf(input: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  fetch: GmailFetch;
  timeoutMs?: number;
  /** The token endpoint. The default is GOOGLE_TOKEN_URL. */
  url?: string;
}): Promise<AccessTokenResult> {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: input.clientId,
    client_secret: input.clientSecret,
    refresh_token: input.refreshToken
  });
  let response: Response;
  try {
    response = await input.fetch(input.url ?? GOOGLE_TOKEN_URL, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: body.toString(),
      signal: AbortSignal.timeout(input.timeoutMs ?? GMAIL_TIMEOUT_MS)
    });
  } catch (error) {
    console.warn(`evm-relay: the Google token refresh failed: ${errorName(error)}.`);
    return FAILED;
  }
  const answer = await answerJson(response);
  if (!response.ok) {
    // RFC 6749, section 5.2: `invalid_grant` comes with the status 400.
    if (response.status === 400 && isRecord(answer) && answer.error === 'invalid_grant') {
      return { ok: false, reason: 'revoked' };
    }
    console.warn(`evm-relay: the Google token refresh answered ${response.status}.`);
    return FAILED;
  }
  if (
    response.status !== 200 ||
    !isRecord(answer) ||
    !isAccessToken(answer.access_token) ||
    typeof answer.token_type !== 'string' ||
    answer.token_type.toLowerCase() !== 'bearer'
  ) {
    console.warn('evm-relay: the Google token refresh gave an answer that is not valid.');
    return FAILED;
  }
  return { ok: true, accessToken: answer.access_token };
}

/** True when a 403 answer of Gmail names a rate limit or a quota. */
function isRateLimitAnswer(answer: unknown): boolean {
  if (!isRecord(answer) || !isRecord(answer.error)) return false;
  const { status, errors } = answer.error;
  if (status === 'RESOURCE_EXHAUSTED') return true;
  if (!Array.isArray(errors)) return false;
  return errors.some(item => isRecord(item) && typeof item.reason === 'string' && RATE_LIMIT_REASONS.has(item.reason));
}

/**
 * Send one RFC 5322 message (see `mimeMessage`) as the connected operator. `unauthorized`: Gmail answered 401 or 403
 * (not a rate limit), so the access token or the permission is not valid. `rate_limited`: Gmail answered 429, or 403
 * with a rate limit or quota reason. `failed`: each other failure, a time-out included. A time-out can come after Gmail
 * sent the message, so a retry can send it two times.
 */
export async function sendEmail(input: {
  accessToken: string;
  message: string;
  fetch: GmailFetch;
  timeoutMs?: number;
  /** The send endpoint. The default is GMAIL_SEND_URL. */
  url?: string;
}): Promise<SendResult> {
  if (!isAccessToken(input.accessToken)) return FAILED;
  let response: Response;
  try {
    response = await input.fetch(input.url ?? GMAIL_SEND_URL, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({ raw: base64UrlEncode(new TextEncoder().encode(input.message)) }),
      signal: AbortSignal.timeout(input.timeoutMs ?? GMAIL_TIMEOUT_MS)
    });
  } catch (error) {
    console.warn(`evm-relay: the Gmail send failed: ${errorName(error)}.`);
    return FAILED;
  }
  if (response.status >= 200 && response.status < 300) {
    // The message is sent. The body (the message id) is not necessary.
    await discard(response);
    return { ok: true };
  }
  console.warn(`evm-relay: the Gmail send answered ${response.status}.`);
  switch (response.status) {
    case 401:
      await discard(response);
      return { ok: false, reason: 'unauthorized' };
    case 403:
      return isRateLimitAnswer(await answerJson(response))
        ? { ok: false, reason: 'rate_limited' }
        : { ok: false, reason: 'unauthorized' };
    case 429:
      await discard(response);
      return { ok: false, reason: 'rate_limited' };
    default:
      await discard(response);
      return FAILED;
  }
}

/**
 * Ask Google to revoke a refresh token (RFC 7009). True when Google answered 200. Each other answer, a time-out
 * included, is false: the caller has removed the token already, so a failure changes nothing.
 */
export async function revokeToken(input: {
  token: string;
  fetch: GmailFetch;
  timeoutMs?: number;
  /** The revocation endpoint. The default is GOOGLE_REVOKE_URL. */
  url?: string;
}): Promise<boolean> {
  let response: Response;
  try {
    response = await input.fetch(input.url ?? GOOGLE_REVOKE_URL, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: input.token }).toString(),
      signal: AbortSignal.timeout(input.timeoutMs ?? REVOKE_TIMEOUT_MS)
    });
  } catch (error) {
    console.warn(`evm-relay: the Google token revocation failed: ${errorName(error)}.`);
    return false;
  }
  await discard(response);
  if (response.status === 200) return true;
  console.warn(`evm-relay: the Google token revocation answered ${response.status}.`);
  return false;
}

/**
 * A simple `local@domain` address. The local part is a dot-atom (RFC 5322, section 3.2.3) with no quoted text. The
 * domain has two or more labels of letters, digits and hyphens. No space, control character, comma, angle bracket,
 * quote, parenthesis, colon, semicolon or backslash can match.
 */
const ATOM = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+";
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
const ADDRESS = new RegExp(`^${ATOM}(?:\\.${ATOM})*@${LABEL}(?:\\.${LABEL})+$`);
/** The longest local part (RFC 5321, section 4.5.3.1.1). */
const MAX_LOCAL_PART = 64;
/** The longest line of a header before the Worker folds it (RFC 5322, section 2.1.1). */
const FOLD_AT = 78;
/** The longest line of the base64 body (RFC 2045, section 6.8). */
const BODY_LINE = 76;
/**
 * The most UTF-8 bytes in one encoded word. A line with an encoded word is at most 76 characters (RFC 2047, section 2).
 * The first word follows `Subject: ` (9 characters): 39 bytes are 52 base64 characters, so the line is 73 characters.
 * Each other word follows one space on a folded line: 45 bytes are 60 base64 characters, so the line is 73 characters.
 */
const FIRST_WORD_BYTES = 39;
const ENCODED_WORD_BYTES = 45;
const CRLF = '\r\n';

/** True for a simple `local@domain` address that cannot add a header. */
export function isSimpleAddress(address: string): boolean {
  const at = address.lastIndexOf('@');
  return address.length <= MAX_ADDRESS_LENGTH && at > 0 && at <= MAX_LOCAL_PART && ADDRESS.test(address);
}

function checkedAddress(address: string): string {
  if (!isSimpleAddress(address)) throw new Error('An email address is not a simple local@domain address.');
  return address;
}

/** The base64 text of the bytes. */
function base64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * The subject as an RFC 2047 encoded word or words (`=?UTF-8?B?...?=`), each one at most FIRST_WORD_BYTES or
 * ENCODED_WORD_BYTES UTF-8 bytes of the text. The split is only between code points, so each word decodes to valid
 * UTF-8 by itself. The words go on folded lines.
 */
function encodedWords(subject: string): string {
  const encoder = new TextEncoder();
  const words: string[] = [];
  let chunk = '';
  let chunkBytes = 0;
  for (const codePoint of subject) {
    const size = encoder.encode(codePoint).length;
    const limit = words.length === 0 ? FIRST_WORD_BYTES : ENCODED_WORD_BYTES;
    if (chunkBytes + size > limit) {
      words.push(chunk);
      chunk = '';
      chunkBytes = 0;
    }
    chunk += codePoint;
    chunkBytes += size;
  }
  if (chunk !== '') words.push(chunk);
  return words.map(word => `=?UTF-8?B?${base64(encoder.encode(word))}?=`).join(`${CRLF} `);
}

/**
 * The Subject header value. An ASCII subject stays as it is. A subject with a non-ASCII character, or with `=?` (a
 * reader can take it as an encoded word), becomes encoded words.
 */
function subjectValue(subject: string): string {
  if (hasControlCharacter(subject)) throw new Error('The subject has a control character.');
  if (subject.length > MAX_SUBJECT_LENGTH) throw new Error('The subject is too long.');
  const ascii = /^[\x20-\x7e]*$/.test(subject);
  return ascii && !subject.includes('=?') ? subject : encodedWords(subject);
}

/** The To header value: the addresses with commas, folded so that each line is at most 78 characters if possible. */
function toValue(addresses: readonly string[]): string {
  let value = '';
  let lineLength = 'To: '.length;
  addresses.forEach((address, index) => {
    const last = index === addresses.length - 1;
    const part = last ? address : `${address},`;
    if (index > 0 && lineLength + 1 + part.length > FOLD_AT) {
      value += `${CRLF} ${part}`;
      lineLength = 1 + part.length;
    } else {
      value += index > 0 ? ` ${part}` : part;
      lineLength += (index > 0 ? 1 : 0) + part.length;
    }
  });
  return value;
}

/** The body in base64 lines of 76 characters, with CRLF line ends in the text first (RFC 2046, section 4.1.1). */
function bodyValue(text: string): string {
  const bytes = new TextEncoder().encode(text.replace(/\r\n|\r|\n/g, CRLF));
  if (bytes.length > MAX_BODY_BYTES) throw new Error('The body is too long.');
  const encoded = base64(bytes);
  const lines: string[] = [];
  for (let index = 0; index < encoded.length; index += BODY_LINE) lines.push(encoded.slice(index, index + BODY_LINE));
  return lines.join(CRLF);
}

/**
 * The RFC 5322 text of a plain-text email, with CRLF line ends. It throws an Error with a fixed message (no value of
 * the input) for an address that is not a simple `local@domain` address, an empty recipient list, more than
 * MAX_RECIPIENTS recipients, a subject with a control character or too long, and a body that is too long.
 */
export function mimeMessage(input: { from: string; to: readonly string[]; subject: string; text: string }): string {
  const from = checkedAddress(input.from);
  if (input.to.length === 0) throw new Error('The recipient list is empty.');
  if (input.to.length > MAX_RECIPIENTS) throw new Error('The recipient list is too long.');
  const to = input.to.map(checkedAddress);
  const headers = [
    `From: ${from}`,
    `To: ${toValue(to)}`,
    `Subject: ${subjectValue(input.subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    // RFC 3834: an automatic message. Mail systems do not answer it with an out-of-office reply.
    'Auto-Submitted: auto-generated'
  ];
  return `${headers.join(CRLF)}${CRLF}${CRLF}${bodyValue(input.text)}${CRLF}`;
}
