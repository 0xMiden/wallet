import { act, renderHook, waitFor } from '@testing-library/react';

import { useSdkWasmReady } from './use-sdk-wasm-ready';

describe('useSdkWasmReady', () => {
  it('tracks shared settlement across fulfillment and rejection and keeps separate promises isolated', async () => {
    const sdk = require('@miden-sdk/miden-sdk/lazy');
    const deferred = () => {
      let resolve!: () => void;
      let reject!: (err: Error) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };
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
});
