export type PerpsErrorCode =
  | 'INSUFFICIENT_MARGIN'
  | 'WOULD_MATCH'
  | 'INVALID_TICK'
  | 'MIN_NOTIONAL'
  | 'AGENT_UNAPPROVED'
  | 'ORACLE_BAND'
  | 'CLOSE_ONLY'
  | 'STALE_PRICE'
  | 'NONCE_REJECTED'
  | 'RATE_LIMITED'
  | 'NETWORK'
  | 'USER_REJECTED'
  | 'UNKNOWN';

export class PerpsError extends Error {
  constructor(
    readonly code: PerpsErrorCode,
    readonly i18nKey: string,
    message: string,
    readonly retryable = false,
    readonly rawDetail?: string
  ) {
    super(message);
    this.name = 'PerpsError';
  }
}

export function classifyHyperliquidError(raw: unknown): PerpsError {
  if (raw instanceof PerpsError) return raw;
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
          : String(raw ?? 'Unknown Perps error');
  const lc = text.toLowerCase();

  if (lc.includes('perps_close_only') || lc.includes('close-only')) {
    return new PerpsError('CLOSE_ONLY', 'perpsErrorCloseOnly', text, false, text);
  }
  if (lc.includes('stale')) {
    return new PerpsError('STALE_PRICE', 'perpsErrorStalePrice', text, true, text);
  }
  if (
    lc.includes('insufficient margin') ||
    lc.includes('insufficient balance') ||
    /insufficient\s+(?:withdrawable|spot|perp|hypercore\s+usdc)/i.test(lc)
  ) {
    return new PerpsError('INSUFFICIENT_MARGIN', 'perpsErrorInsufficientMargin', text, false, text);
  }
  if (lc.includes('immediately match') || lc.includes('post only') || lc.includes('alo')) {
    return new PerpsError('WOULD_MATCH', 'perpsErrorWouldMatch', text, false, text);
  }
  if (lc.includes('invalid price') || lc.includes('invalid tick') || lc.includes('tick size')) {
    return new PerpsError('INVALID_TICK', 'perpsErrorInvalidTick', text, false, text);
  }
  if (lc.includes('minimum value') || lc.includes('min notional') || lc.includes('at least $10')) {
    return new PerpsError('MIN_NOTIONAL', 'perpsErrorMinNotional', text, false, text);
  }
  if (
    lc.includes('user or api wallet does not exist') ||
    lc.includes('agent_not_initialized') ||
    lc.includes('must deposit before performing actions')
  ) {
    return new PerpsError('AGENT_UNAPPROVED', 'perpsErrorAgentUnapproved', text, false, text);
  }
  if (lc.includes('oracle') || lc.includes('price too far')) {
    return new PerpsError('ORACLE_BAND', 'perpsErrorOracleBand', text, false, text);
  }
  if (lc.includes('nonce') || lc.includes('duplicate')) {
    return new PerpsError('NONCE_REJECTED', 'perpsErrorNonceRejected', text, false, text);
  }
  if (lc.includes('429') || lc.includes('rate limit') || lc.includes('too many requests')) {
    return new PerpsError('RATE_LIMITED', 'perpsErrorRateLimited', text, true, text);
  }
  if (lc.includes('user rejected') || lc.includes('cancelled') || lc.includes('canceled') || lc.includes('declined')) {
    return new PerpsError('USER_REJECTED', 'perpsErrorUserRejected', text, false, text);
  }
  if (
    lc.includes('abort') ||
    lc.includes('timeout') ||
    lc.includes('timed out') ||
    lc.includes('network') ||
    lc.includes('failed to fetch') ||
    lc.includes('http 5')
  ) {
    return new PerpsError('NETWORK', 'perpsErrorNetwork', text, true, text);
  }
  return new PerpsError('UNKNOWN', 'perpsErrorUnknown', text, false, text);
}
