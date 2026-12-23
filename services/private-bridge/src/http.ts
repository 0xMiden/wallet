import { ApiError, internalError, invalidRequest, tooLarge } from './errors';
import type { ErrorBody } from './types';

/** The largest request body, in bytes. A release body is under 10 KiB. */
export const MAX_BODY_BYTES = 64 * 1024;

export const NO_STORE: Record<string, string> = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff'
};

/** True for a JSON object that is not an array. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function json<T extends object>(body: T, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...NO_STORE, ...headers } });
}

/** An error that is not an ApiError can contain private data, so the caller sees only a fixed text. */
export function errorResponse(error: unknown): Response {
  const known = error instanceof ApiError ? error : internalError();
  return json({ error: known.code, message: known.message } satisfies ErrorBody, known.status, known.headers);
}

/** Read a JSON object body. Refuse a body over MAX_BODY_BYTES before the parse. */
export async function readJson(request: Request): Promise<Record<string, unknown>> {
  const declared = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw tooLarge();
  const reader = request.body?.getReader();
  if (!reader) throw invalidRequest('The request body is missing.');
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    text += decoder.decode(part.value, { stream: true });
  }
  text += decoder.decode();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw invalidRequest('The request body is not valid JSON.');
  }
  if (!isRecord(value)) throw invalidRequest('The request body must be a JSON object.');
  return value;
}
