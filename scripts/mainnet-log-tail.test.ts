/** @jest-environment node */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { logTailReport, sanitizedErrorCause, sanitizedTail } from './mainnet-log-tail.mjs';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('mainnet log tail sanitization', () => {
  it('strips ANSI escapes, explicit secrets, hex/key runs, .near accounts, seed phrases, and auth headers', () => {
    const rawSecret = 'super-secret-value-1234';
    const raw = [
      `\x1b[31merror\x1b[0m leaking ${rawSecret}`,
      `url-encoded ${encodeURIComponent('alpha beta gamma delta')}`,
      `hex 0x${'ab'.repeat(24)}`,
      `key ${'Z'.repeat(40)}`,
      'account alice.pool.near failed',
      'phrase abandon ability able about above absent absorb abstract absurd abuse access accident',
      'Authorization: Bearer abcdef1234567890',
      'api_key=mysecretvalue',
      '    at helper (file:///Users/private/secret/path.ts)'
    ].join('\n');

    const cleaned = sanitizedTail(raw, [rawSecret, 'alpha beta gamma delta']);
    expect(cleaned).not.toContain('\x1b');
    expect(cleaned).not.toContain(rawSecret);
    expect(cleaned).not.toContain('alpha%20beta');
    expect(cleaned).not.toContain('ab'.repeat(16));
    expect(cleaned).not.toContain('Z'.repeat(32));
    expect(cleaned).not.toContain('alice.pool.near');
    expect(cleaned).not.toContain('abandon ability able');
    expect(cleaned).not.toContain('abcdef1234567890');
    expect(cleaned).not.toContain('mysecretvalue');
    expect(cleaned).not.toContain('/Users/private/secret/path.ts');
    expect(cleaned).toContain('[redacted]');
    expect(cleaned).toContain('[redacted-hex]');
    expect(cleaned).toContain('[redacted-key]');
    expect(cleaned).toContain('[redacted-account]');
    expect(cleaned).toContain('[redacted-words]');
  });

  it('bounds line count and line length', () => {
    const lines = Array.from({ length: 80 }, (_, index) => `line-${index}-${'x-'.repeat(230)}`);
    const cleaned = sanitizedTail(lines.join('\n'));
    const outLines = cleaned.split('\n');
    expect(outLines).toHaveLength(60);
    expect(outLines[0]).toContain('line-20-');
    expect(outLines[0]?.endsWith('...')).toBe(true);
    expect(outLines[0]?.length).toBe(403);
  });

  it('extracts and sanitizes the deepest wrapped error cause on one bounded line', () => {
    const secret = 'e2e-mainnet-secret-9999';
    const root = new TypeError(`rpc failed for ${secret} at https://rpc.example.com?k=1`);
    const wrapped = new Error('outer failure', { cause: root });
    const cause = sanitizedErrorCause(wrapped, { E2E_MAINNET_TOKEN: secret });
    expect(cause).not.toContain(secret);
    expect(cause).not.toContain('https://rpc.example.com');
    expect(cause).toContain('TypeError:');
    expect(cause).toContain('[url]');
    expect(cause.length).toBeLessThanOrEqual(300);
  });

  it('handles short/trimmed/escaped/reflowed secrets, non-Error causes, deep cause chains, and standalone queries', () => {
    const cleaned = sanitizedTail(
      [
        'short ok123 kept',
        'form-plus alpha%3Fbeta+gamma',
        'reflowed alpha [ts] beta\n[ts] gamma delta',
        'escaped foo\\"bar baz',
        '["abandon","ability","able","about","above","absent","absorb","abstract","absurd","abuse","access","accident"]',
        '    at fn (native)'
      ].join('\n'),
      ['   ok123   ', 'alpha?beta gamma', 'alpha beta gamma delta', 'foo"bar baz']
    );
    expect(cleaned).toContain('ok123');
    expect(cleaned).not.toContain('alpha%3Fbeta+gamma');
    expect(cleaned).not.toContain('[ts] beta');
    expect(cleaned).not.toContain('foo\\"bar');
    expect(cleaned).not.toContain('abandon');
    expect(cleaned).toContain('[redacted-words]');
    expect(cleaned).toContain('at fn (native)');

    const deep = new Error('l6', {
      cause: new Error('l5', {
        cause: new Error('l4', {
          cause: new Error('l3', {
            cause: new Error('l2', {
              cause: new Error('l1', { cause: new Error('l0-ignored') })
            })
          })
        })
      })
    });
    expect(sanitizedErrorCause(deep)).toContain('l1');
    expect(sanitizedErrorCause({ message: 'failed /path?token=abc123' })).toBe('failed /path?[query]');
    expect(sanitizedErrorCause(Object.create(null))).toBe('Unstringifiable error');
    expect(
      sanitizedErrorCause(new Error('prefix line1\nline2'), { E2E_MAINNET_MULTILINE: 'line1\nline2' })
    ).not.toContain('line1');
    const longMessage = ['headline error', ...Array.from({ length: 70 }, (_, i) => `detail-${i}`)].join('\n');
    expect(sanitizedErrorCause(new Error(longMessage))).toBe('Error: headline error');
  });

  it('avoids catastrophic backtracking on long separator runs and escaped newline-word runs', () => {
    const start = Date.now();
    const cleaned = sanitizedTail(`abandon${'-'.repeat(80)}mismatch`, [
      'abandon ability able about above absent absorb abstract absurd abuse access accident'
    ]);
    const escapedWords = Array.from({ length: 12 }, () => 'abandon').join('\\n');
    const escapedRun = `${Array.from({ length: 22 }, () => 'abc').join('\\n')}abcdefghi`;
    const escapedStart = Date.now();
    const escapedCleaned = sanitizedTail(`${escapedWords}\n${escapedRun}\nalpha\\tbeta\\ngamma`, ['alpha beta gamma']);
    expect(Date.now() - start).toBeLessThan(1_000);
    expect(Date.now() - escapedStart).toBeLessThan(1_000);
    expect(cleaned).toContain('abandon');
    expect(escapedCleaned).not.toContain('abandon\\nabandon');
    expect(escapedCleaned).toContain('[redacted-words]');
    expect(escapedCleaned).not.toContain('alpha\\tbeta\\ngamma');
  });

  it('reports sanitized tails for existing files and notes missing files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mainnet-log-tail-'));
    tempDirs.push(dir);
    const present = join(dir, 'run.log');
    const missing = join(dir, 'absent.log');
    writeFileSync(present, 'hello supersecret999 world\n');
    const report = logTailReport([present, missing], { E2E_MAINNET_SECRET: 'supersecret999' });
    expect(report).toContain('### run.log');
    expect(report).not.toContain('supersecret999');
    expect(report).toContain('[redacted]');
    expect(report).toContain('### absent.log\n\nNo log was written.');
  });
});
