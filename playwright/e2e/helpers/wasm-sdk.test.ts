/**
 * @jest-environment node
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { createWasmMidenSdkLoader } from './wasm-sdk.mjs';

const WASM_SDK_PATH = path.resolve(__dirname, 'wasm-sdk.mjs');

describe('createWasmMidenSdkLoader', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('memoizes WASM initialization across concurrent and repeated calls', async () => {
    const sdk = { NoteType: { Private: 0, Public: 1 } };
    const wasmBytes = Uint8Array.of(0, 97, 115, 109);
    const wasmUrl = 'file:///fake/sdk/Cargo-abc123_bg.wasm';
    const wbgInit = jest.fn(async () => undefined);
    const listDir = jest.fn(async () => ['index.js', 'Cargo-abc123.js', 'eager.js']);
    const readWasm = jest.fn(async () => wasmBytes);
    const importModule = jest.fn(async (specifier: string) => {
      if (specifier.endsWith('/Cargo-abc123.js')) return { __wbg_init: wbgInit, __wasm_url: wasmUrl };
      if (specifier.endsWith('/index.js')) return sdk;
      throw new Error(`unexpected module import: ${specifier}`);
    });

    const load = createWasmMidenSdkLoader({
      sdkDir: '/fake/sdk',
      importModule,
      listDir,
      readWasm
    });

    const first = load();
    const second = load();
    expect(second).toBe(first);

    await expect(Promise.all([first, second])).resolves.toEqual([sdk, sdk]);
    await expect(load()).resolves.toBe(sdk);

    expect(listDir).toHaveBeenCalledTimes(1);
    expect(readWasm).toHaveBeenCalledTimes(1);
    expect(readWasm).toHaveBeenCalledWith(new URL(wasmUrl));
    expect(wbgInit).toHaveBeenCalledTimes(1);
    expect(wbgInit).toHaveBeenCalledWith({ module_or_path: wasmBytes });
    expect(importModule).toHaveBeenCalledTimes(2);
    expect(importModule).toHaveBeenNthCalledWith(1, 'file:///fake/sdk/Cargo-abc123.js');
    expect(importModule).toHaveBeenNthCalledWith(2, 'file:///fake/sdk/index.js');
  });

  it('rejects with the missing-glue error when no Cargo-*.js exists and clears the failed promise', async () => {
    const emptyDir = mkdtempSync(path.join(os.tmpdir(), 'wasm-sdk-empty-'));
    tempDirs.push(emptyDir);

    const importModule = jest.fn();
    const load = createWasmMidenSdkLoader({ sdkDir: emptyDir, importModule });

    await expect(load()).rejects.toThrow('SDK WASM glue is missing');
    await expect(load()).rejects.toThrow('SDK WASM glue is missing');
    expect(importModule).not.toHaveBeenCalled();
  });

  it('allows recovery on a subsequent call after an initialization failure', async () => {
    const sdk = { ready: true };
    let files: string[] = [];
    const load = createWasmMidenSdkLoader({
      sdkDir: new URL('file:///fake/sdk'),
      listDir: async () => files,
      readWasm: async () => Uint8Array.of(1),
      importModule: async (specifier: string) =>
        specifier.endsWith('/Cargo-1.js')
          ? { __wbg_init: async () => undefined, __wasm_url: 'file:///fake/a.wasm' }
          : sdk
    });

    await expect(load()).rejects.toThrow('SDK WASM glue is missing');
    files = ['Cargo-1.js'];
    await expect(load()).resolves.toBe(sdk);
  });
});

describe('loadWasmMidenSdk (Node ESM)', () => {
  jest.setTimeout(60_000);

  it('bootstraps the installed dist/st WASM SDK once per process', async () => {
    const script = `
      import assert from 'node:assert/strict';
      import { loadWasmMidenSdk } from ${JSON.stringify(pathToFileURL(WASM_SDK_PATH).href)};
      const first = loadWasmMidenSdk();
      const second = loadWasmMidenSdk();
      assert.strictEqual(first, second);
      const sdk = await first;
      const third = await loadWasmMidenSdk();
      assert.strictEqual(third, sdk);
      assert.equal(typeof sdk.NoteType?.Public, 'number');
      assert.equal(typeof sdk.NoteType?.Private, 'number');
      assert.equal(typeof sdk.TransactionResult?.deserialize, 'function');
      assert.equal(typeof sdk.Address?.fromBech32, 'function');
      console.log('ok');
    `;
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(process.execPath, ['--input-type=module', '-e', script], { timeout: 30_000 }, (error, out, err) => {
        if (error) {
          reject(new Error(`${error.message}\n${err}`));
          return;
        }
        resolve(out.trim());
      });
    });
    expect(stdout).toBe('ok');
  });
});
