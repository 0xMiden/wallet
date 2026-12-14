import { useEffect, useRef, useState } from 'react';

import { MidenClient } from '@miden-sdk/miden-sdk/lazy';

let lastReadyFn: unknown;
let lastRawReadyPromise: Promise<unknown> | undefined;
let lastWrappedReadyPromise: Promise<void> | undefined;
const settledReadyPromises = new WeakSet<Promise<unknown>>();

function getSdkWasmReadyPromise(): Promise<void> | undefined {
  const readyFn = MidenClient?.ready;
  if (typeof readyFn !== 'function') return undefined;
  let raw: Promise<unknown>;
  try {
    raw = Promise.resolve(readyFn.call(MidenClient));
  } catch {
    return Promise.resolve();
  }
  if (readyFn === lastReadyFn && raw === lastRawReadyPromise && lastWrappedReadyPromise) {
    return lastWrappedReadyPromise;
  }
  const wrapped = raw.then(
    () => {
      settledReadyPromises.add(wrapped);
    },
    () => {
      settledReadyPromises.add(wrapped);
    }
  );
  lastReadyFn = readyFn;
  lastRawReadyPromise = raw;
  lastWrappedReadyPromise = wrapped;
  return wrapped;
}

/**
 * Subscribes a React component to SDK WASM readiness settlement (both fulfillment
 * and rejection) so fallback-capable consumers recompute or proceed once
 * initialization settles, and initializes synchronously to `true` when the
 * returned readiness promise is already settled.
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
    void Promise.resolve(promise).then(() => {
      if (active) setWasmReady(true);
    });
    return () => {
      active = false;
    };
  }, [wasmReady]);

  return wasmReady;
}
