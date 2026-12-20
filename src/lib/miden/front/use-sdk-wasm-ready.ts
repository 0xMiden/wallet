import { useEffect, useRef, useState } from 'react';

import { MidenClient } from '@miden-sdk/miden-sdk/lazy';

type ReadyFn = ((...args: unknown[]) => unknown) & { _isMockFunction?: boolean };

let lastReadyFn: ReadyFn | undefined;
let lastRawReadyPromise: Promise<unknown> | undefined;
let lastWrappedReadyPromise: Promise<void> | undefined;
const settledReadyFns = new WeakSet<ReadyFn>();
const inFlightByReadyFn = new WeakMap<ReadyFn, Promise<void>>();
const settledReadyPromises = new WeakSet<Promise<void>>();

function getSdkWasmReadyPromise(): Promise<void> | undefined {
  const readyFn = MidenClient?.ready as ReadyFn | undefined;
  if (typeof readyFn !== 'function') return undefined;

  const isMockFn = Boolean(readyFn._isMockFunction);
  if (!isMockFn) {
    if (settledReadyFns.has(readyFn)) return undefined;
    const inFlight = inFlightByReadyFn.get(readyFn);
    if (inFlight) return inFlight;
  }

  let raw: Promise<unknown>;
  try {
    raw = Promise.resolve(readyFn.call(MidenClient));
  } catch {
    return undefined;
  }

  if (readyFn === lastReadyFn && raw === lastRawReadyPromise && lastWrappedReadyPromise) {
    return lastWrappedReadyPromise;
  }

  const wrapped: Promise<void> = raw.then(
    () => {
      if (!isMockFn) {
        settledReadyFns.add(readyFn);
        inFlightByReadyFn.delete(readyFn);
      }
      settledReadyPromises.add(wrapped);
    },
    () => {
      if (!isMockFn) {
        settledReadyFns.add(readyFn);
        inFlightByReadyFn.delete(readyFn);
      }
      settledReadyPromises.add(wrapped);
    }
  );
  if (!isMockFn) {
    inFlightByReadyFn.set(readyFn, wrapped);
  }
  lastReadyFn = readyFn;
  lastRawReadyPromise = raw;
  lastWrappedReadyPromise = wrapped;
  return wrapped;
}

/**
 * Subscribes a React component to SDK WASM readiness settlement (both fulfillment
 * and rejection) so fallback-capable consumers recompute or proceed once
 * initialization settles, and initializes synchronously to `true` when already settled.
 */
export function useSdkWasmReady(): boolean {
  const readyPromiseRef = useRef<Promise<void> | undefined>();
  const [wasmReady, setWasmReady] = useState<boolean>(() => {
    if (!readyPromiseRef.current) {
      readyPromiseRef.current = getSdkWasmReadyPromise();
    }
    const promise = readyPromiseRef.current;
    return !promise || settledReadyPromises.has(promise);
  });

  useEffect(() => {
    if (wasmReady) return;
    let active = true;
    const promise = readyPromiseRef.current ?? getSdkWasmReadyPromise();
    if (!promise) {
      setWasmReady(true);
      return;
    }
    void promise.then(() => {
      if (active) setWasmReady(true);
    });
    return () => {
      active = false;
    };
  }, [wasmReady]);

  return wasmReady;
}
