/**
 * Automatic mock for @openzeppelin/guardian-client.
 *
 * ESM package pulled in transitively by guardian/signer.ts and guardian/digest.ts.
 */

import {
  GUARDIAN_ERROR_CODES,
  normalizeGuardianErrorCode
} from '../../node_modules/@openzeppelin/guardian-client/dist/error-codes.js';

export class GuardianHttpClient {
  constructor(..._args: unknown[]) {}
  setSigner = jest.fn();
  getState = jest.fn();
  getPubkey = jest.fn();
  getStatus = jest.fn();
  // Used by the guardian auto-detection probe (lib/miden/guardian/discover).
  // Defaults to "this operator doesn't hold the account", which is the real
  // server's answer for an unknown key commitment.
  lookupAccountByKeyCommitment = jest.fn(async () => ({ accounts: [] }));
}

export class GuardianHttpError extends Error {
  readonly status: number;
  readonly statusText: string;
  readonly body: string;
  readonly code: string | null;
  readonly rawCode: string | null;
  readonly userMessage?: string;
  readonly meta?: { retryable: boolean; [key: string]: unknown };
  constructor(status: number, statusText = '', body = '', _retryAfterHeader?: string | null) {
    let parsed: { code: string; message: string; meta: { retryable: boolean; [key: string]: unknown } } | undefined;
    try {
      const json = JSON.parse(body);
      if (
        typeof json === 'object' &&
        json !== null &&
        typeof json.code === 'string' &&
        typeof json.message === 'string' &&
        typeof json.meta === 'object' &&
        json.meta !== null &&
        !Array.isArray(json.meta) &&
        typeof json.meta.retryable === 'boolean'
      ) {
        parsed = json;
      }
    } catch {
      parsed = undefined;
    }
    super(`GUARDIAN HTTP error ${status}: ${statusText}${parsed ? ` - ${parsed.message}` : ''}`);
    this.name = 'GuardianHttpError';
    this.status = status;
    this.statusText = statusText;
    this.body = body;
    this.code = parsed ? normalizeGuardianErrorCode(parsed.code) : null;
    this.rawCode = parsed?.code ?? null;
    this.userMessage = parsed?.message;
    if (parsed?.meta) {
      const normalizedMeta: { retryable: boolean; [key: string]: unknown } = { ...parsed.meta };
      if (typeof parsed.meta.blocking_proposal_id === 'string' && normalizedMeta.blockingProposalId === undefined) {
        normalizedMeta.blockingProposalId = parsed.meta.blocking_proposal_id;
      }
      if (typeof parsed.meta.retry_after_secs === 'number' && normalizedMeta.retryAfterSecs === undefined) {
        normalizedMeta.retryAfterSecs = parsed.meta.retry_after_secs;
      }
      this.meta = normalizedMeta;
    }
  }
  isRetryable(): boolean {
    return this.meta?.retryable ?? this.status === 429;
  }
  retryAfterSecs(): number | undefined {
    const raw = this.meta?.retryAfterSecs ?? this.meta?.retry_after_secs;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
  }
}

// The real list, so a test checks the vocabulary the wallet ships. error-codes.js imports nothing.
export { GUARDIAN_ERROR_CODES };

export class RequestAuthPayload {
  constructor(..._args: unknown[]) {}
  toWord = jest.fn(() => new Uint8Array(32));
}
