import { awaitWithAbort, isAbortError, throwIfAborted, toAbortError } from './abort';

describe('abort helpers', () => {
  it('classifies DOMException and Error instances named AbortError', () => {
    expect(isAbortError(new DOMException('cancelled', 'AbortError'))).toBe(true);
    const err = new Error('cancelled');
    err.name = 'AbortError';
    expect(isAbortError(err)).toBe(true);
    expect(isAbortError(new Error('other'))).toBe(false);
    expect(isAbortError({ name: 'AbortError' })).toBe(false);
    expect(isAbortError('AbortError')).toBe(false);
  });

  it('builds, throws, and awaits abort errors consistently', async () => {
    const controller = new AbortController();
    controller.abort('user cancelled');
    expect(toAbortError(controller.signal)).toMatchObject({ name: 'AbortError', message: 'user cancelled' });
    expect(() => throwIfAborted(controller.signal)).toThrow('user cancelled');
    await expect(awaitWithAbort(new Promise(() => {}), controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
      message: 'user cancelled'
    });

    const lateRejected = Promise.reject(new Error('late rejection'));
    let unhandled: unknown = null;
    const onUnhandled = (reason: unknown) => {
      unhandled = reason;
    };
    process.once('unhandledRejection', onUnhandled);
    try {
      await expect(awaitWithAbort(lateRejected, controller.signal)).rejects.toMatchObject({
        name: 'AbortError',
        message: 'user cancelled'
      });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(unhandled).toBeNull();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    expect(toAbortError()).toMatchObject({ name: 'AbortError', message: 'Operation aborted' });
    const errController = new AbortController();
    errController.abort(new Error('reason error'));
    expect(toAbortError(errController.signal)).toMatchObject({ name: 'AbortError', message: 'reason error' });
    expect(toAbortError(errController.signal, msg => new TypeError(msg))).toEqual(new TypeError('reason error'));
    expect(() => throwIfAborted(new AbortController().signal)).not.toThrow();

    await expect(awaitWithAbort('plain')).resolves.toBe('plain');
    await expect(awaitWithAbort(Promise.resolve(42), new AbortController().signal)).resolves.toBe(42);
    await expect(awaitWithAbort(Promise.reject(new Error('boom')), new AbortController().signal)).rejects.toThrow(
      'boom'
    );

    const active = new AbortController();
    const pending = awaitWithAbort(new Promise(() => {}), active.signal);
    active.abort('cancelled mid-flight');
    await expect(pending).rejects.toMatchObject({ name: 'AbortError', message: 'cancelled mid-flight' });
  });
});
