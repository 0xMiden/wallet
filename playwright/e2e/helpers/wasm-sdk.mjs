import { readFile, readdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const DEFAULT_SDK_DIR = new URL('../../../node_modules/@miden-sdk/miden-sdk/dist/st/', import.meta.url);

/**
 * @param {URL | string} sdkDir
 * @returns {URL}
 */
function normalizeSdkDirUrl(sdkDir) {
  const url = sdkDir instanceof URL ? sdkDir : pathToFileURL(sdkDir);
  return url.href.endsWith('/') ? url : new URL(`${url.href}/`);
}

/**
 * Bootstrap `@miden-sdk/miden-sdk`'s single-threaded browser WASM artifact once per process so Node helpers work
 * without a native addon (including source-linked SDKs).
 *
 * @template T
 * @param {{
 *   sdkDir?: URL | string;
 *   importModule?: (specifier: string) => Promise<any>;
 *   listDir?: (dir: URL) => Promise<string[]>;
 *   readWasm?: (url: URL) => Promise<Uint8Array>;
 * }} [options]
 * @returns {() => Promise<T>}
 */
export function createWasmMidenSdkLoader({
  sdkDir = DEFAULT_SDK_DIR,
  importModule = specifier => import(specifier),
  listDir = dir => readdir(dir),
  readWasm = url => readFile(url)
} = {}) {
  /** @type {Promise<T> | null} */
  let sdkPromise = null;
  return () => {
    sdkPromise ??= (async () => {
      const baseDir = normalizeSdkDirUrl(sdkDir);
      const cargo = (await listDir(baseDir)).find(name => /^Cargo-.*\.js$/.test(name));
      if (!cargo) throw new Error('SDK WASM glue is missing');
      const wasm = await importModule(new URL(cargo, baseDir).href);
      await wasm.__wbg_init({ module_or_path: await readWasm(new URL(wasm.__wasm_url)) });
      return importModule(new URL('index.js', baseDir).href);
    })().catch(error => {
      sdkPromise = null;
      throw error;
    });
    return sdkPromise;
  };
}

/** @type {() => Promise<typeof import('@miden-sdk/miden-sdk/lazy')>} */
const loadDefaultWasmMidenSdk = createWasmMidenSdkLoader();

/**
 * @returns {Promise<typeof import('@miden-sdk/miden-sdk/lazy')>}
 */
export function loadWasmMidenSdk() {
  return loadDefaultWasmMidenSdk();
}
