/**
 * @jest-environment node
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { sdkWasmProblems } from './check-single-sdk-wasm.mjs';

function dist(files: Record<string, string>) {
  const root = mkdtempSync(path.join(tmpdir(), 'sdk-wasm-'));
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), body);
  }
  return root;
}

describe('sdkWasmProblems', () => {
  it('accepts one referenced SDK wasm', () => {
    const root = dist({
      'static/miden_client_web.Bj5yaHaf.wasm': 'wasm',
      'chunks/Cargo.js': "new URL('/static/miden_client_web.Bj5yaHaf.wasm', import.meta.url)"
    });
    expect(sdkWasmProblems(root)).toEqual([]);
  });

  it('accepts a build with no wasm at all', () => {
    expect(sdkWasmProblems(dist({ 'index.js': 'x' }))).toEqual([]);
  });

  it('rejects the four copies the 1.18.3 mobile package shipped', () => {
    const root = dist({
      'static/miden_client_web.Bj5yaHaf.wasm': 'wasm',
      'assets/miden_client_web-Bj5yaHaf.wasm': 'wasm',
      'assets/miden_client_web.wasm': 'wasm',
      'assets/assets/miden_client_web.wasm': 'wasm',
      'chunks/Cargo.js': "new URL('/static/miden_client_web.Bj5yaHaf.wasm', import.meta.url)",
      'assets/Cargo-worker.js': "new URL('/assets/miden_client_web-Bj5yaHaf.wasm', import.meta.url)",
      'assets/web-client-methods-worker.js': "new URL('assets/miden_client_web.wasm', self.location.href)"
    });
    expect(sdkWasmProblems(root)).toEqual([expect.stringMatching(/^4 copies of the SDK wasm: /)]);
  });

  it('rejects a wasm nothing references', () => {
    const root = dist({ 'static/other.abc.wasm': 'wasm', 'index.js': 'x' });
    expect(sdkWasmProblems(root)).toEqual([`no script or page references ${path.join('static', 'other.abc.wasm')}`]);
  });
});
