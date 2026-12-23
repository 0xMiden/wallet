// The owner of the Miden SDK instance: it loads the WebAssembly module, gives it a fetch with time limits and an
// in-memory IndexedDB, and can drop all of it.
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';

import type { Session } from './releaser';
import wasm from '../vendor/miden_client_web.wasm';
import { createSdk, type VendoredSdk } from '../vendor/sdk.mjs';

/** The time limit of one request. A prove takes 3 to 5 seconds, but the prover can have a queue. */
const REQUEST_TIMEOUT_MS = 20_000;
const PROVER_TIMEOUT_MS = 90_000;

interface Databases {
  open(...args: [name: string, version?: number]): object;
  deleteDatabase(name: string): object;
  databases(): Promise<object[]>;
  cmp(left: unknown, right: unknown): number;
}

let databases: Databases = new IDBFactory();
// The SDK reads `indexedDB` one time. This object sends each call to the current databases, so they can be replaced.
const currentDatabases: Databases = {
  open: (...args) => databases.open(...args),
  deleteDatabase: name => databases.deleteDatabase(name),
  databases: () => databases.databases(),
  cmp: (left, right) => databases.cmp(left, right)
};
Reflect.set(globalThis, 'indexedDB', currentDatabases);

const silent = (): void => undefined;
/** The SDK logs account IDs and note IDs. */
const SILENT_CONSOLE = { debug: silent, error: silent, info: silent, log: silent, trace: silent, warn: silent };

const trapListeners = new Set<() => void>();
globalThis.addEventListener('unhandledrejection', event => {
  // The runtime logs a rejection that nobody handles, and its text can contain IDs.
  event.preventDefault();
  if (event.reason instanceof WebAssembly.RuntimeError) for (const listener of trapListeners) listener();
});

interface Instance {
  readonly sdk: VendoredSdk;
  readonly requests: AbortController;
}

function makeInstance(proverUrl: string): Instance {
  const requests = new AbortController();
  // The database library of the SDK keeps its first copy here, and that copy would keep a dropped instance in memory.
  Reflect.deleteProperty(globalThis, Symbol.for('Dexie'));
  const proverHost = new URL(proverUrl).host;
  const sdk = createSdk({
    wasm,
    console: SILENT_CONSOLE,
    fetch: (input, init) => {
      const request = new Request(input, init);
      const limit = new URL(request.url).host === proverHost ? PROVER_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
      const signal = AbortSignal.any([request.signal, requests.signal, AbortSignal.timeout(limit)]);
      return fetch(request, { signal });
    }
  });
  return { sdk, requests };
}

export function createSession(proverUrl: string): Session<VendoredSdk> {
  let instance: Instance | null = null;
  return {
    acquire: async () => {
      instance ??= makeInstance(proverUrl);
      const { sdk } = instance;
      await sdk.MidenClient.ready();
      return sdk;
    },
    drop: () => {
      instance?.requests.abort();
      instance = null;
    },
    clearDatabases: () => {
      databases = new IDBFactory();
    },
    wasmBytes: sdk => sdk.wasmMemoryBytes(),
    watchTraps: onTrap => {
      trapListeners.add(onTrap);
      return () => trapListeners.delete(onTrap);
    }
  };
}
