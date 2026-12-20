import { act, renderHook, waitFor } from '@testing-library/react';

import { useSdkWasmReady } from './use-sdk-wasm-ready';

function deferred() {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('useSdkWasmReady', () => {
  it('tracks shared settlement across fulfillment and rejection and keeps separate mock promises isolated', async () => {
    const sdk = require('@miden-sdk/miden-sdk/lazy');
    const ok = deferred();
    const err = deferred();
    const pending = deferred();
    const readySpy = jest
      .spyOn(sdk.MidenClient, 'ready')
      .mockReturnValueOnce(ok.promise)
      .mockReturnValueOnce(ok.promise)
      .mockReturnValueOnce(err.promise)
      .mockReturnValueOnce(err.promise)
      .mockReturnValueOnce(pending.promise);

    try {
      const m1 = renderHook(() => useSdkWasmReady());
      expect(m1.result.current).toBe(false);
      await act(async () => {
        ok.resolve();
        await ok.promise;
      });
      await waitFor(() => expect(m1.result.current).toBe(true));
      expect(renderHook(() => useSdkWasmReady()).result.current).toBe(true);

      const m3 = renderHook(() => useSdkWasmReady());
      expect(m3.result.current).toBe(false);
      await act(async () => {
        err.reject(new Error('wasm init failed'));
        await err.promise.catch(() => undefined);
      });
      await waitFor(() => expect(m3.result.current).toBe(true));
      expect(renderHook(() => useSdkWasmReady()).result.current).toBe(true);

      expect(renderHook(() => useSdkWasmReady()).result.current).toBe(false);
    } finally {
      readySpy.mockRestore();
    }
  });

  it('deduplicates concurrent calls and initializes synchronously to true for async SDK ready() across remounts', async () => {
    const sdk = require('@miden-sdk/miden-sdk/lazy');
    const origReady = sdk.MidenClient.ready;
    const ok = deferred();
    let okCalls = 0;
    sdk.MidenClient.ready = async () => {
      okCalls += 1;
      await ok.promise;
    };

    try {
      const m1 = renderHook(() => useSdkWasmReady());
      const m2 = renderHook(() => useSdkWasmReady());
      expect(m1.result.current).toBe(false);
      expect(m2.result.current).toBe(false);
      expect(okCalls).toBe(1);

      await act(async () => {
        ok.resolve();
        await ok.promise;
      });
      await waitFor(() => {
        expect(m1.result.current).toBe(true);
        expect(m2.result.current).toBe(true);
      });

      expect(renderHook(() => useSdkWasmReady()).result.current).toBe(true);
      expect(okCalls).toBe(1);

      const err = deferred();
      let errCalls = 0;
      sdk.MidenClient.ready = async () => {
        errCalls += 1;
        await err.promise;
      };
      const m3 = renderHook(() => useSdkWasmReady());
      expect(m3.result.current).toBe(false);

      await act(async () => {
        err.reject(new Error('wasm init failed'));
        await err.promise.catch(() => undefined);
      });
      await waitFor(() => expect(m3.result.current).toBe(true));
      expect(renderHook(() => useSdkWasmReady()).result.current).toBe(true);
      expect(errCalls).toBe(1);

      sdk.MidenClient.ready = () => {
        throw new Error('sync wasm failure');
      };
      expect(renderHook(() => useSdkWasmReady()).result.current).toBe(true);
    } finally {
      sdk.MidenClient.ready = origReady;
    }
  });
});
