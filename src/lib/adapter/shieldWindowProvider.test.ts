import { createShieldWindowProvider, installShieldWindowProvider } from './shieldWindowProvider';
import { MidenPageMessageType } from './types';

describe('shieldWindowProvider (EIP-6963)', () => {
  it('announces EIP-6963 provider without clobbering window.ethereum by default', () => {
    const existingEth = { isMetaMask: true };
    (window as any).ethereum = existingEth;
    const announced: any[] = [];
    const listener = (e: Event) => announced.push((e as CustomEvent).detail);
    window.addEventListener('eip6963:announceProvider', listener);

    const provider = installShieldWindowProvider();
    expect(announced.length).toBeGreaterThanOrEqual(1);
    expect(announced.at(-1)?.info).toMatchObject({
      name: 'Bread (Burner Shield)',
      rdns: 'io.miden.bread.shield'
    });
    expect(announced.at(-1)?.provider).toBe(provider);
    expect((window as any).ethereum).toBe(existingEth);

    window.dispatchEvent(new Event('eip6963:requestProvider'));
    expect(announced.length).toBeGreaterThanOrEqual(2);

    window.removeEventListener('eip6963:announceProvider', listener);
    delete (window as any).ethereum;
  });

  it('correlates request/response over postMessage and emits pushed SW events', async () => {
    const postSpy = jest.spyOn(window, 'postMessage').mockImplementation((msg: any) => {
      if (msg?.type === MidenPageMessageType.Request && msg.payload?.__shield) {
        queueMicrotask(() => {
          window.dispatchEvent(
            new MessageEvent('message', {
              source: window,
              data: {
                type: MidenPageMessageType.Response,
                reqId: msg.reqId,
                payload: { result: ['0x1111111111111111111111111111111111111111'] }
              }
            })
          );
        });
      }
    });

    const provider = createShieldWindowProvider(() => '*');
    const changed: unknown[] = [];
    provider.on('accountsChanged', a => changed.push(a));

    const accounts = await provider.request({ method: 'eth_requestAccounts' });
    expect(accounts).toEqual(['0x1111111111111111111111111111111111111111']);

    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: {
          type: 'MIDEN_SHIELD_EVENT',
          event: 'accountsChanged',
          args: [['0x2222222222222222222222222222222222222222']]
        }
      })
    );
    expect(changed).toEqual([['0x2222222222222222222222222222222222222222']]);
    postSpy.mockRestore();
  });

  it('cleans up pending entry when window.postMessage throws DataCloneError', async () => {
    let capturedReqId: unknown;
    const deleteSpy = jest.spyOn(Map.prototype, 'delete');
    const postSpy = jest.spyOn(window, 'postMessage').mockImplementation((msg: any) => {
      capturedReqId = msg?.reqId;
      if (msg?.payload?.method === 'eth_sendTransaction') {
        throw new DOMException('Failed to clone params', 'DataCloneError');
      }
      queueMicrotask(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: window,
            data: { type: MidenPageMessageType.Response, reqId: msg.reqId, payload: { result: '0x2105' } }
          })
        );
      });
    });

    try {
      const provider = createShieldWindowProvider(() => 'https://dapp.example');
      await expect(provider.request({ method: 'eth_sendTransaction', params: [() => undefined] })).rejects.toThrow(
        'Failed to clone params'
      );

      expect(typeof capturedReqId).toBe('string');
      expect(deleteSpy).toHaveBeenCalledWith(capturedReqId);

      deleteSpy.mockClear();
      window.dispatchEvent(
        new MessageEvent('message', {
          source: window,
          data: { type: MidenPageMessageType.Response, reqId: capturedReqId, payload: { result: 'late' } }
        })
      );
      expect(deleteSpy).not.toHaveBeenCalledWith(capturedReqId);
      await expect(provider.request({ method: 'eth_chainId' })).resolves.toBe('0x2105');
    } finally {
      deleteSpy.mockRestore();
      postSpy.mockRestore();
    }
  });

  it('times out hanging requests after 300s, clears timers on settle, and validates method/origin/off', async () => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
    const deleteSpy = jest.spyOn(Map.prototype, 'delete');
    const postSpy = jest.spyOn(window, 'postMessage').mockImplementation((msg: any) => {
      if (msg?.payload?.method === 'eth_chainId') {
        queueMicrotask(() => {
          window.dispatchEvent(
            new MessageEvent('message', {
              source: window,
              data: { type: MidenPageMessageType.Response, reqId: msg.reqId, payload: { result: '0x2105' } }
            })
          );
        });
      }
      if (msg?.payload?.method === 'eth_throwClone') {
        throw new DOMException('clone failed', 'DataCloneError');
      }
    });

    try {
      const provider = createShieldWindowProvider(() => 'https://dapp.example');
      expect(provider.isBreadShield).toBe(true);

      await expect(provider.request({ method: '' })).rejects.toMatchObject({ code: -32602 });

      const opaqueProvider = createShieldWindowProvider(() => 'null');
      await expect(opaqueProvider.request({ method: 'eth_chainId' })).rejects.toMatchObject({ code: 4100 });

      const hanging = provider.request({ method: 'eth_blockNumber' });
      let settledEarly = false;
      hanging.then(
        () => {
          settledEarly = true;
        },
        () => {
          settledEarly = true;
        }
      );
      expect(jest.getTimerCount()).toBe(1);
      // Must stay pending past a single 300s backend confirmation window.
      jest.advanceTimersByTime(300_000);
      await Promise.resolve();
      expect(settledEarly).toBe(false);
      jest.advanceTimersByTime(600_000);
      await expect(hanging).rejects.toMatchObject({ code: 4900, message: 'Burner Shield request timed out' });
      expect(jest.getTimerCount()).toBe(0);
      expect(deleteSpy).toHaveBeenCalled();

      await expect(provider.request({ method: 'eth_chainId' })).resolves.toBe('0x2105');
      expect(jest.getTimerCount()).toBe(0);

      await expect(provider.request({ method: 'eth_throwClone' })).rejects.toThrow('clone failed');
      expect(jest.getTimerCount()).toBe(0);

      const seen: unknown[] = [];
      const listener = (val: unknown) => seen.push(val);
      expect(provider.on('chainChanged', listener)).toBe(provider);
      expect(provider.off('chainChanged', listener)).toBe(provider);
      window.dispatchEvent(
        new MessageEvent('message', {
          source: window,
          data: { type: 'MIDEN_SHIELD_EVENT', event: 'chainChanged', args: ['0xa4b1'] }
        })
      );
      expect(seen).toEqual([]);
    } finally {
      deleteSpy.mockRestore();
      postSpy.mockRestore();
      jest.useRealTimers();
    }
  });
});
