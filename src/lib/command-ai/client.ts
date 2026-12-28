import { monotonicNowMs } from '../miden/sync-backoff';
import { readCappedText, ResponseTooLargeError } from '../remote-json';
import { type AiCompilerOutput, type CommandHelpTopic, parseAiCompilerOutput } from './schema';

export const COMMAND_AI_PROXY_STORAGE_KEY = 'bread_command_ai_proxy_url';

export type CommandAiErrorCode =
  | 'unconfigured'
  | 'unavailable'
  | 'rate_limited'
  | 'invalid_response'
  | 'timeout'
  | 'aborted';

export class CommandAiClientError extends Error {
  readonly code: CommandAiErrorCode;

  constructor(code: CommandAiErrorCode, message: string) {
    super(message);
    this.name = 'CommandAiClientError';
    this.code = code;
  }
}

export interface RedactedClarificationSnapshot {
  missingSlot: string;
  allowedOptionIds: string[];
  draft: {
    action: string;
    asset: string | null;
    to_asset: string | null;
    from_chain: string | null;
    to_chain: string | null;
    hasAmount: boolean;
    hasRecipient: boolean;
    provider: string | null;
    note_type: string | null;
    earn_op: string | null;
  };
}

export interface CompileCommandRequest {
  redactedText: string;
  snapshot?: RedactedClarificationSnapshot;
  helpContext?: CommandHelpTopic | null;
  endpoint?: string;
  signal?: AbortSignal;
}

const REQUEST_TIMEOUT_MS = 12_000;
const TOTAL_FALLBACK_BUDGET_MS = 24_000;
const COMMAND_AI_ANSWERS = ['performance'];
const MAX_RESPONSE_BYTES = 64 * 1024;
const CAPABILITY_CACHE_TTL_MS = 5 * 60_000;
const CAPABILITY_CACHE_MAX_ENTRIES = 32;

interface EndpointCapabilities {
  noAnswersUntil?: number;
  noCombinedUntil?: number;
}

const endpointCapabilities = new Map<string, EndpointCapabilities>();

export function resetCommandAiCapabilityCacheForTests(): void {
  endpointCapabilities.clear();
}

function getFreshCapabilities(endpoint: string, now: number): { noAnswers: boolean; noCombined: boolean } {
  const entry = endpointCapabilities.get(endpoint);
  if (!entry) return { noAnswers: false, noCombined: false };
  if (entry.noAnswersUntil !== undefined && entry.noAnswersUntil <= now) delete entry.noAnswersUntil;
  if (entry.noCombinedUntil !== undefined && entry.noCombinedUntil <= now) delete entry.noCombinedUntil;
  if (entry.noAnswersUntil === undefined && entry.noCombinedUntil === undefined) {
    endpointCapabilities.delete(endpoint);
    return { noAnswers: false, noCombined: false };
  }
  // Refresh insertion order for LRU eviction.
  endpointCapabilities.delete(endpoint);
  endpointCapabilities.set(endpoint, entry);
  return {
    noAnswers: entry.noAnswersUntil !== undefined,
    noCombined: entry.noCombinedUntil !== undefined
  };
}

function pruneCapabilityCache(now: number): void {
  for (const [key, entry] of endpointCapabilities) {
    if (entry.noAnswersUntil !== undefined && entry.noAnswersUntil <= now) delete entry.noAnswersUntil;
    if (entry.noCombinedUntil !== undefined && entry.noCombinedUntil <= now) delete entry.noCombinedUntil;
    if (entry.noAnswersUntil === undefined && entry.noCombinedUntil === undefined) {
      endpointCapabilities.delete(key);
    }
  }
  while (endpointCapabilities.size >= CAPABILITY_CACHE_MAX_ENTRIES) {
    const oldest = endpointCapabilities.keys().next().value;
    if (oldest === undefined) break;
    endpointCapabilities.delete(oldest);
  }
}

function markCapabilityUnsupported(endpoint: string, key: keyof EndpointCapabilities, now: number): void {
  const existing = endpointCapabilities.get(endpoint);
  if (!existing) pruneCapabilityCache(now);
  const next: EndpointCapabilities = existing ? { ...existing } : {};
  next[key] = now + CAPABILITY_CACHE_TTL_MS;
  endpointCapabilities.delete(endpoint);
  endpointCapabilities.set(endpoint, next);
}

function clearCapabilityUnsupported(endpoint: string, key: keyof EndpointCapabilities): void {
  const existing = endpointCapabilities.get(endpoint);
  if (!existing) return;
  delete existing[key];
  if (existing.noAnswersUntil === undefined && existing.noCombinedUntil === undefined) {
    endpointCapabilities.delete(endpoint);
  }
}

export function resolveCommandAiEndpoint(override?: string): string | null {
  const candidates = [
    override,
    typeof globalThis.localStorage !== 'undefined'
      ? globalThis.localStorage.getItem(COMMAND_AI_PROXY_STORAGE_KEY)
      : null,
    process.env.COMMAND_AI_PROXY_URL
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim().replace(/\/+$/, '');
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'https:') return trimmed;
      if (parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
        return trimmed;
      }
    } catch {
      continue;
    }
  }
  return null;
}

function exceedsContentLength(response: Response): boolean {
  const raw = response.headers?.get?.('content-length');
  if (!raw) return false;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > MAX_RESPONSE_BYTES;
}

async function readBadRequestMessage(response: Response, signal: AbortSignal): Promise<string | null> {
  if (response.status !== 400) return null;
  if (exceedsContentLength(response)) return null;
  try {
    const rawText = await readCappedText(response, MAX_RESPONSE_BYTES);
    if (rawText === null) return null;
    const body: unknown = JSON.parse(rawText);
    return typeof body === 'object' && body !== null && 'message' in body && typeof body.message === 'string'
      ? body.message
      : null;
  } catch (error) {
    if (error instanceof ResponseTooLargeError) return null;
    if (signal.aborted) throw error;
    return null;
  }
}

async function parseCompileResponse(response: Response, allowExplain: boolean): Promise<AiCompilerOutput> {
  if (response.status === 429) {
    throw new CommandAiClientError('rate_limited', 'AI command service rate limited');
  }
  if (!response.ok) {
    throw new CommandAiClientError('unavailable', `AI command service returned ${response.status}`);
  }
  if (exceedsContentLength(response)) {
    throw new CommandAiClientError('invalid_response', 'AI command response exceeded size limit');
  }

  let rawText: string | null;
  try {
    rawText = await readCappedText(response, MAX_RESPONSE_BYTES);
  } catch (error) {
    if (error instanceof ResponseTooLargeError) {
      throw new CommandAiClientError('invalid_response', 'AI command response exceeded size limit');
    }
    throw error;
  }
  if (rawText === null) {
    throw new CommandAiClientError('invalid_response', 'AI command response was not valid JSON');
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    throw new CommandAiClientError('invalid_response', 'AI command response was not valid JSON');
  }

  const compilerPayload =
    typeof parsedJson === 'object' && parsedJson !== null && 'output' in parsedJson
      ? (parsedJson as { output: unknown }).output
      : parsedJson;
  const output = parseAiCompilerOutput(compilerPayload);
  if (!output) {
    throw new CommandAiClientError('invalid_response', 'AI command response failed schema validation');
  }
  if (!allowExplain && output.op === 'explain') {
    throw new CommandAiClientError('invalid_response', 'Unexpected explanation');
  }
  return output;
}

export async function compileCommandPrompt(req: CompileCommandRequest): Promise<AiCompilerOutput> {
  const endpoint = resolveCommandAiEndpoint(req.endpoint);
  if (!endpoint) {
    throw new CommandAiClientError('unconfigured', 'AI command proxy endpoint is not configured');
  }

  const deadline = monotonicNowMs() + TOTAL_FALLBACK_BUDGET_MS;

  const runAttempt = async <T>(
    execute: (signal: AbortSignal, throwIfAborted: () => void) => Promise<T>
  ): Promise<T> => {
    if (req.signal?.aborted) {
      throw new CommandAiClientError('aborted', 'AI command request was aborted');
    }
    const remainingMs = Math.min(REQUEST_TIMEOUT_MS, deadline - monotonicNowMs());
    if (remainingMs <= 0) {
      throw new CommandAiClientError('timeout', 'AI command request timed out');
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort('timeout'), remainingMs);
    const onExternalAbort = () => controller.abort('external');
    const throwIfAborted = () => {
      if (req.signal?.aborted) {
        throw new CommandAiClientError('aborted', 'AI command request was aborted');
      }
      if (controller.signal.aborted) {
        throw new CommandAiClientError('timeout', 'AI command request timed out');
      }
    };
    req.signal?.addEventListener('abort', onExternalAbort, { once: true });
    try {
      const result = await execute(controller.signal, throwIfAborted);
      throwIfAborted();
      return result;
    } catch (error) {
      throwIfAborted();
      if (error instanceof CommandAiClientError) throw error;
      throw new CommandAiClientError('unavailable', 'AI command service unreachable');
    } finally {
      clearTimeout(timeout);
      controller.abort();
      req.signal?.removeEventListener('abort', onExternalAbort);
    }
  };

  const postCompile = (options: { answers: boolean; includeHelp: boolean; includeSnapshot: boolean }) =>
    runAttempt(async (signal, throwIfAborted) => {
      const response = await fetch(`${endpoint}/v1/compile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'omit',
        body: JSON.stringify({
          redactedText: req.redactedText,
          ...(options.includeHelp && req.helpContext !== undefined ? { helpContext: req.helpContext } : {}),
          ...(options.includeSnapshot && req.snapshot ? { snapshot: req.snapshot } : {}),
          ...(options.answers ? { answers: COMMAND_AI_ANSWERS } : {})
        }),
        signal
      });
      throwIfAborted();
      if (response.status === 400) {
        const badRequest = await readBadRequestMessage(response, signal);
        return { kind: 'bad_request' as const, response, badRequest };
      }
      const output = await parseCompileResponse(response, options.includeHelp);
      return { kind: 'ok' as const, output };
    });

  const cached = getFreshCapabilities(endpoint, Date.now());
  const wantsHelp = req.helpContext !== undefined;
  const wantsCombined = wantsHelp && req.snapshot !== undefined;
  let includeAnswers = wantsHelp && !cached.noAnswers;

  // A first message or follow-up may get an answer the app renders itself. Older Workers may refuse the answers
  // flag or a combined helpContext + snapshot payload, so fall back gracefully and cache rejections per endpoint.
  const sendWithAnswersFallback = async (includeHelp: boolean, includeSnapshot: boolean) => {
    let result = await postCompile({ answers: includeAnswers, includeHelp, includeSnapshot });
    if (result.kind === 'bad_request' && includeAnswers && result.badRequest === 'Unexpected field: answers.') {
      markCapabilityUnsupported(endpoint, 'noAnswersUntil', Date.now());
      includeAnswers = false;
      result = await postCompile({ answers: false, includeHelp, includeSnapshot });
    }
    return result;
  };

  const runLegacyTwoStep = async (fromCombinedFallback: boolean): Promise<AiCompilerOutput> => {
    const helpResult = await sendWithAnswersFallback(true, false);
    if (helpResult.kind === 'bad_request') {
      if (!fromCombinedFallback && helpResult.badRequest === 'Invalid help context.') {
        clearCapabilityUnsupported(endpoint, 'noCombinedUntil');
      }
      return await parseCompileResponse(helpResult.response, true);
    }
    if (fromCombinedFallback) {
      markCapabilityUnsupported(endpoint, 'noCombinedUntil', Date.now());
    }
    if (helpResult.output.op === 'explain' || helpResult.output.op === 'query_performance') {
      return helpResult.output;
    }
    const snapshotResult = await postCompile({ answers: false, includeHelp: false, includeSnapshot: true });
    if (snapshotResult.kind === 'bad_request') {
      return await parseCompileResponse(snapshotResult.response, false);
    }
    return snapshotResult.output;
  };

  if (wantsCombined && cached.noCombined) {
    return await runLegacyTwoStep(false);
  }

  const first = await sendWithAnswersFallback(wantsHelp, true);
  if (first.kind === 'ok') return first.output;
  if (wantsCombined && first.badRequest === 'Invalid help context.') {
    return await runLegacyTwoStep(true);
  }
  return await parseCompileResponse(first.response, wantsHelp);
}
