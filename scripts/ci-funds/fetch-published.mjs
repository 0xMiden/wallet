#!/usr/bin/env node
/**
 * Fetches the currently published CI funds data.json if it exists.
 *
 * Allows an explicit HTTP 404 (first deploy before data.json exists) without writing --out, validates HTTP 200 JSON,
 * and fails non-zero on network timeouts, other HTTP errors, or invalid JSON so pages builds never wipe history.
 *
 * Uses only Node built-ins because pages.yml's build-and-deploy job runs without yarn install.
 */
import { realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const DEFAULT_PUBLISHED_URL = 'https://0xmiden.github.io/wallet/ci-funds/data.json';
const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

class FatalFetchError extends Error {}

/** @param {Response} response */
async function cancelBody(response) {
  try {
    await response.body?.cancel();
  } catch {
    // Ignore cancellation failures on discarded responses.
  }
}

/**
 * @param {{
 *   url?: string;
 *   out: string;
 *   fetchImpl?: typeof fetch;
 *   timeoutMs?: number;
 *   attempts?: number;
 *   retryDelayMs?: number;
 *   log?: (line: string) => void;
 * }} options
 */
export async function fetchPublished({
  url = DEFAULT_PUBLISHED_URL,
  out,
  fetchImpl = fetch,
  timeoutMs = 30000,
  attempts = 3,
  retryDelayMs = 1000,
  log = console.log
}) {
  if (!out) throw new Error('--out is required');
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`Timed out after ${timeoutMs} ms`)), timeoutMs);
    try {
      const response = await fetchImpl(url, { signal: controller.signal });
      if (response.status === 404) {
        await cancelBody(response);
        log('No published CI funds data yet.');
        return { status: 404, written: false };
      }
      if (response.status === 200) {
        const text = await response.text();
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new FatalFetchError(`Published CI funds data is not valid JSON: ${message}`, { cause: error });
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new FatalFetchError('Published CI funds data must be a JSON object.');
        }
        await mkdir(dirname(out), { recursive: true });
        await writeFile(out, text);
        return { status: 200, written: true };
      }
      await cancelBody(response);
      const httpError = new Error(
        `Could not read published CI funds data (HTTP ${response.status}); refusing to overwrite history.`
      );
      if (!RETRYABLE_STATUSES.has(response.status)) throw new FatalFetchError(httpError.message);
      lastError = httpError;
      if (attempt === attempts) throw lastError;
    } catch (error) {
      if (error instanceof FatalFetchError) throw error;
      const err = error instanceof Error ? error : new Error(String(error));
      lastError = err.message.startsWith('Could not read published CI funds data')
        ? err
        : new Error(`Could not read published CI funds data (${err.message}); refusing to overwrite history.`, {
            cause: err
          });
      if (attempt === attempts) throw lastError;
    } finally {
      clearTimeout(timer);
    }
    if (retryDelayMs > 0) await delay(retryDelayMs * attempt);
  }
  throw lastError ?? new Error('Could not read published CI funds data.');
}

async function main() {
  const { values } = parseArgs({
    options: {
      url: { type: 'string', default: DEFAULT_PUBLISHED_URL },
      out: { type: 'string' },
      'timeout-ms': { type: 'string', default: '30000' },
      attempts: { type: 'string', default: '3' }
    }
  });
  const timeoutMs = Number(values['timeout-ms']);
  const attempts = Number(values.attempts);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('--timeout-ms must be positive');
  if (!Number.isInteger(attempts) || attempts <= 0) throw new Error('--attempts must be a positive integer');
  await fetchPublished({
    url: values.url,
    out: values.out ?? '',
    timeoutMs,
    attempts
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch(error => {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
