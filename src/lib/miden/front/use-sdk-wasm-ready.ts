import { useEffect, useState } from 'react';

import { ensureSdkWasmReady } from 'lib/miden-chain/constants';

/**
 * Subscribes a React component to SDK WASM readiness so address canonicalization
 * recomputes once `Address.fromBech32` and `AccountId.fromHex` stop falling back.
 */
export function useSdkWasmReady(): boolean {
  const [wasmReady, setWasmReady] = useState(false);

  useEffect(() => {
    let active = true;
    void Promise.resolve(ensureSdkWasmReady?.()).then(
      () => {
        if (active) setWasmReady(true);
      },
      () => undefined
    );
    return () => {
      active = false;
    };
  }, []);

  return wasmReady;
}
