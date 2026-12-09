import type { UserErrorId } from 'lib/telemetry/user-visible-error-contract';

export type PredictionsErrorCode =
  | 'VALIDATION'
  | 'INSUFFICIENT_BALANCE'
  | 'MIN_NOTIONAL'
  | 'CLOSE_ONLY'
  | 'STALE_PRICE'
  | 'AGENT_UNAPPROVED'
  | 'RATE_LIMITED'
  | 'NETWORK'
  | 'USER_REJECTED'
  | 'WITHDRAW_FAILED'
  | 'CANCEL_FAILED'
  | 'UNKNOWN';

export class PredictionsError extends Error {
  constructor(
    readonly code: PredictionsErrorCode,
    readonly userErrorId: UserErrorId,
    message: string,
    readonly retryable = false,
    readonly rawDetail?: string
  ) {
    super(message);
    this.name = 'PredictionsError';
  }
}

export function classifyPredictionsError(
  raw: unknown,
  fallbackId: UserErrorId = 'predictionsOrderSubmitFailed'
): PredictionsError {
  if (raw instanceof PredictionsError) return raw;
  const text =
    typeof raw === 'string'
      ? raw
      : raw instanceof Error
        ? raw.message
        : typeof raw === 'object' &&
            raw !== null &&
            'message' in raw &&
            typeof (raw as { message: unknown }).message === 'string'
          ? (raw as { message: string }).message
          : String(raw ?? 'Unknown Predictions error');
  const lc = text.toLowerCase();

  if (raw instanceof SyntaxError || (raw instanceof Error && raw.name === 'SyntaxError')) {
    return new PredictionsError('NETWORK', fallbackId, text, true, text);
  }

  if (lc.includes('predictions_close_only') || lc.includes('close-only') || lc.includes('selling existing')) {
    return new PredictionsError('CLOSE_ONLY', 'predictionsPositionActionFailed', text, false, text);
  }
  if (
    lc.includes('invalid price') ||
    lc.includes('tick') ||
    lc.includes('integer share') ||
    lc.includes('minimum value') ||
    lc.includes('min notional') ||
    lc.includes('at least $10') ||
    lc.includes('must lie strictly in (0, 1)')
  ) {
    const code: PredictionsErrorCode =
      lc.includes('minimum') || lc.includes('min notional') ? 'MIN_NOTIONAL' : 'VALIDATION';
    return new PredictionsError(code, 'predictionsOrderValidationError', text, false, text);
  }
  if (
    lc.includes('insufficient balance') ||
    lc.includes('insufficient spot') ||
    lc.includes('must deposit before performing actions')
  ) {
    return new PredictionsError('INSUFFICIENT_BALANCE', 'predictionsOrderValidationError', text, false, text);
  }
  if (lc.includes('stale')) {
    return new PredictionsError('STALE_PRICE', 'predictionsOrderSubmitFailed', text, true, text);
  }
  if (lc.includes('user or api wallet does not exist') || lc.includes('agent_not_initialized')) {
    return new PredictionsError('AGENT_UNAPPROVED', 'predictionsOrderSubmitFailed', text, false, text);
  }
  if (lc.includes('429') || lc.includes('rate limit') || lc.includes('too many requests')) {
    return new PredictionsError('RATE_LIMITED', fallbackId, text, true, text);
  }
  if (
    lc.includes('user rejected') ||
    lc.includes('user denied') ||
    lc.includes('user cancelled') ||
    lc.includes('user canceled') ||
    lc.includes('request rejected') ||
    lc.includes('declined')
  ) {
    return new PredictionsError('USER_REJECTED', fallbackId, text, false, text);
  }
  if (
    lc.includes('abort') ||
    lc.includes('timeout') ||
    lc.includes('timed out') ||
    lc.includes('network') ||
    lc.includes('failed to fetch') ||
    lc.includes('load failed') ||
    lc.includes('fetch failed') ||
    lc.includes('http 408') ||
    lc.includes('http 5') ||
    lc.includes('econnreset') ||
    lc.includes('econnrefused') ||
    lc.includes('etimedout') ||
    lc.includes('enotfound') ||
    lc.includes('ehostunreach') ||
    lc.includes('enetunreach') ||
    lc.includes('epipe') ||
    lc.includes('esockettimedout') ||
    lc.includes('eai_again') ||
    lc.includes('socket hang up') ||
    lc.includes('connection reset') ||
    lc.includes('connection refused') ||
    lc.includes('connection closed') ||
    lc.includes('unexpected end of json') ||
    lc.includes('unexpected token') ||
    lc.includes('is not valid json') ||
    lc.includes('json parse error') ||
    lc.includes('json.parse:') ||
    lc.includes('unterminated string in json') ||
    lc.includes('in json at position') ||
    lc.includes('expected property name') ||
    lc.includes('invalid hyperliquid exchange response')
  ) {
    return new PredictionsError('NETWORK', fallbackId, text, true, text);
  }
  return new PredictionsError('UNKNOWN', fallbackId, text, false, text);
}
