/**
 * @jest-environment node
 */
import { runNativeKeyboardJourney } from './dapp-mobile-keyboard';
import type { CommandResult } from './dapp-command-server';
import type { NativeKeyboardLayout } from './dapp-mobile-device';

const visible: NativeKeyboardLayout = {
  keyboardVisible: true,
  keyboardTop: 500,
  fieldFrame: { x: 20, y: 120, width: 340, height: 48 },
  webViewFrame: { x: 0, y: 0, width: 390, height: 844 }
};
const hidden: NativeKeyboardLayout = { ...visible, keyboardVisible: false, keyboardTop: null };
const pageAnswer = (
  inputValue: string,
  activeField: string | null = 'Keyboard input',
  visibility = 'visible'
): CommandResult =>
  ({
    status: 'ok',
    value: { visibility, form: { activeField, inputValue } },
    enqueuedAt: 1,
    deliveredAt: 2,
    receivedAt: 3
  }) as CommandResult;

function setup(layouts: NativeKeyboardLayout[]) {
  const device = {
    tapAccessibilityLabel: jest.fn(async () => undefined),
    typeText: jest.fn(
      async (
        _device: string,
        _value: string,
        _confirmKey?: (prefix: string, options?: { immediate?: boolean }) => Promise<boolean | void>
      ) => undefined
    ),
    keyboardLayout: jest.fn(async () => layouts.shift() ?? hidden),
    dismissKeyboard: jest.fn(async () => undefined)
  };
  const page = {
    send: jest.fn(
      async (
        _device: string,
        _origin: string,
        _command: string,
        _input?: unknown,
        _timeoutMs?: number
      ): Promise<CommandResult> => pageAnswer('Native typing 1837')
    )
  };
  const wallet = { screenshot: jest.fn(async () => undefined) };
  const testInfo = {
    outputPath: jest.fn(() => '/tmp/native-keyboard-failure.png'),
    attach: jest.fn(async () => undefined)
  };
  return { device, page, wallet, testInfo };
}

describe('native dApp keyboard journey', () => {
  afterEach(() => jest.useRealTimers());

  it('uses native touch and typing, confirms stable visible geometry, reads the value, and dismisses', async () => {
    const context = setup([visible, visible, visible, hidden]);
    context.device.typeText.mockImplementation(async (_device, _value, confirmKey) => {
      await confirmKey?.('N');
      await confirmKey?.('Na');
      return undefined;
    });
    context.page.send
      .mockResolvedValueOnce(pageAnswer(''))
      .mockResolvedValueOnce(pageAnswer(''))
      .mockResolvedValueOnce(pageAnswer('N'))
      .mockResolvedValueOnce(pageAnswer('Na'));

    await runNativeKeyboardJourney({ surface: 'ios', ...context });

    expect(context.device.tapAccessibilityLabel).toHaveBeenCalledWith('A', 'Keyboard input');
    expect(context.device.keyboardLayout).toHaveBeenCalledTimes(4);
    expect(context.device.typeText).toHaveBeenCalledWith('A', 'Native typing 1837', expect.any(Function));
    expect(context.page.send).toHaveBeenCalledWith('A', 'one', '__state', {}, expect.any(Number));
    expect(context.page.send).toHaveBeenCalledTimes(6);
    expect(context.device.dismissKeyboard).toHaveBeenCalledWith('A');
  });

  it('reactivates the iOS input when the first native tap leaves it unfocused', async () => {
    const layouts = [visible, visible, visible, hidden];
    const context = setup([]);
    context.device.keyboardLayout.mockImplementation(async () =>
      context.device.tapAccessibilityLabel.mock.calls.length === 2 ? (layouts.shift() ?? hidden) : hidden
    );
    context.page.send.mockResolvedValueOnce(pageAnswer('', null));

    await expect(runNativeKeyboardJourney({ surface: 'ios', ...context })).resolves.toBeUndefined();

    expect(context.device.tapAccessibilityLabel).toHaveBeenCalledTimes(2);
    expect(context.device.tapAccessibilityLabel).toHaveBeenNthCalledWith(2, 'A', 'Keyboard input');
    expect(context.device.typeText).toHaveBeenCalledTimes(1);
    expect(context.device.typeText).toHaveBeenCalledWith('A', 'Native typing 1837', expect.any(Function));
  });

  it('retaps the intended input before typing when the iOS keyboard opened for the adjacent field', async () => {
    const context = setup([visible, visible, visible, visible, hidden]);
    context.page.send.mockImplementation(async () =>
      context.device.tapAccessibilityLabel.mock.calls.length === 1 && context.device.typeText.mock.calls.length === 0
        ? pageAnswer('', 'Keyboard notes')
        : pageAnswer('Native typing 1837')
    );

    await runNativeKeyboardJourney({ surface: 'ios', ...context });

    expect(context.device.tapAccessibilityLabel).toHaveBeenCalledTimes(2);
    expect(context.device.typeText).toHaveBeenCalledTimes(1);
    expect(context.device.tapAccessibilityLabel.mock.invocationCallOrder[1]).toBeLessThan(
      context.device.typeText.mock.invocationCallOrder[0]!
    );
  });

  it('waits for the field frame to settle before a final iOS reactivation when the keyboard stays on the adjacent field', async () => {
    const moving: NativeKeyboardLayout = {
      ...visible,
      fieldFrame: { x: 20, y: 420, width: 340, height: 48 }
    };
    const settled: NativeKeyboardLayout = {
      ...visible,
      fieldFrame: { x: 20, y: 210, width: 340, height: 48 }
    };
    const beforeDismiss = [moving, settled, settled, settled, settled, settled];
    const context = setup([]);
    context.device.keyboardLayout.mockImplementation(async () =>
      context.device.dismissKeyboard.mock.calls.length > 0 ? hidden : (beforeDismiss.shift() ?? settled)
    );
    context.page.send.mockImplementation(async () =>
      context.device.tapAccessibilityLabel.mock.calls.length < 3 && context.device.typeText.mock.calls.length === 0
        ? pageAnswer('', 'Keyboard notes')
        : pageAnswer('Native typing 1837')
    );

    await runNativeKeyboardJourney({ surface: 'ios', ...context });

    expect(context.device.tapAccessibilityLabel).toHaveBeenCalledTimes(3);
    expect(context.device.keyboardLayout).toHaveBeenCalledTimes(7);
    expect(context.device.typeText).toHaveBeenCalledTimes(1);
    expect(context.device.tapAccessibilityLabel.mock.invocationCallOrder[2]).toBeLessThan(
      context.device.typeText.mock.invocationCallOrder[0]!
    );
  });

  it.each<[string | null, string]>([
    ['Keyboard input', 'visible'],
    [null, 'hidden']
  ])('does not tap again for iOS page state with focus %s and visibility %s', async (activeField, visibility) => {
    const context = setup([]);
    context.page.send.mockResolvedValue(pageAnswer('', activeField, visibility));

    await expect(runNativeKeyboardJourney({ surface: 'ios', ...context })).rejects.toThrow(/did not become visible/);

    expect(context.device.tapAccessibilityLabel).toHaveBeenCalledTimes(1);
    expect(context.device.keyboardLayout).toHaveBeenCalledTimes(12);
    expect(context.device.typeText).not.toHaveBeenCalled();
  });

  it('fails after one reactivation attempt while the iOS keyboard remains hidden', async () => {
    const context = setup([]);
    context.page.send.mockResolvedValue(pageAnswer('', null));

    await expect(runNativeKeyboardJourney({ surface: 'ios', ...context })).rejects.toThrow(/did not become visible/);

    expect(context.device.tapAccessibilityLabel).toHaveBeenCalledTimes(2);
    expect(context.device.keyboardLayout).toHaveBeenCalledTimes(12);
    expect(context.device.typeText).not.toHaveBeenCalled();
  });

  it('continues the original wait when the iOS focus snapshot times out', async () => {
    const context = setup([hidden, hidden, visible, visible, visible, hidden]);
    context.page.send.mockResolvedValueOnce({ status: 'timeout', enqueuedAt: 1, deliveredAt: null });

    await runNativeKeyboardJourney({ surface: 'ios', ...context });

    expect(context.device.tapAccessibilityLabel).toHaveBeenCalledTimes(1);
    expect(context.device.typeText).toHaveBeenCalledWith('A', 'Native typing 1837', expect.any(Function));
  });

  it('does not tap again when only the last read exposes the iOS input', async () => {
    const missingField = { ...hidden, fieldFrame: null };
    const context = setup([...Array.from({ length: 11 }, () => missingField), hidden]);

    await expect(runNativeKeyboardJourney({ surface: 'ios', ...context })).rejects.toThrow(/did not become visible/);

    expect(context.device.tapAccessibilityLabel).toHaveBeenCalledTimes(1);
    expect(context.page.send).not.toHaveBeenCalled();
  });

  it('waits out the presentation cover that hides the field while the keyboard resizes the WebView', async () => {
    const covered = { ...visible, fieldFrame: null, webViewFrame: null };
    const context = setup([covered, visible, visible, covered, visible, hidden]);

    await runNativeKeyboardJourney({ surface: 'android', ...context });

    expect(context.device.keyboardLayout).toHaveBeenCalledTimes(6);
    expect(context.device.typeText).toHaveBeenCalledWith('A', 'Native typing 1837');
    expect(context.device.dismissKeyboard).toHaveBeenCalledWith('A');
  });

  it('waits for typed text that lands after typeText returns', async () => {
    const context = setup([visible, visible, visible, hidden]);
    context.page.send
      .mockResolvedValueOnce(pageAnswer('Native typing 1'))
      .mockResolvedValueOnce(pageAnswer('Native typing 1837'));

    await runNativeKeyboardJourney({ surface: 'android', ...context });

    expect(context.page.send).toHaveBeenCalledTimes(2);
    expect(context.device.keyboardLayout).toHaveBeenCalledTimes(4);
    expect(context.device.dismissKeyboard).toHaveBeenCalledWith('A');
  });

  it('does not read an empty layout after dismissal as a dismissed keyboard', async () => {
    const empty: NativeKeyboardLayout = {
      keyboardVisible: false,
      keyboardTop: null,
      fieldFrame: null,
      webViewFrame: null
    };
    const context = setup([visible, visible, visible, ...Array.from({ length: 12 }, () => empty)]);

    await expect(runNativeKeyboardJourney({ surface: 'ios', ...context })).rejects.toThrow(/after dismissal/);
  });

  it('does not read a zero-area layout after dismissal as a dismissed keyboard', async () => {
    const degenerate: NativeKeyboardLayout = {
      keyboardVisible: false,
      keyboardTop: null,
      fieldFrame: { x: 20, y: 120, width: 0, height: 48 },
      webViewFrame: { x: 0, y: 0, width: 390, height: 0 }
    };
    const context = setup([visible, visible, visible, ...Array.from({ length: 12 }, () => degenerate)]);

    await expect(runNativeKeyboardJourney({ surface: 'android', ...context })).rejects.toThrow(/after dismissal/);
  });

  it('reports the hidden layout when typing hides the keyboard', async () => {
    const context = setup([visible, visible, hidden]);

    await expect(runNativeKeyboardJourney({ surface: 'ios', ...context })).rejects.toThrow(
      /hidden while typing: \{"keyboardVisible":false,"keyboardTop":null/
    );
  });

  it('fails if typing hides the keyboard', async () => {
    const context = setup([visible, visible, hidden]);

    await expect(runNativeKeyboardJourney({ surface: 'android', ...context })).rejects.toThrow(/keyboard.*typing/i);

    expect(context.device.dismissKeyboard).toHaveBeenCalledWith('A');
    expect(context.wallet.screenshot).toHaveBeenCalled();
  });

  it('fails when the keyboard disappears during the stability wait and attaches a device screenshot', async () => {
    const context = setup([visible, hidden]);
    await expect(runNativeKeyboardJourney({ surface: 'android', ...context })).rejects.toThrow(/keyboard.*visible/i);

    expect(context.device.typeText).not.toHaveBeenCalled();
    expect(context.device.dismissKeyboard).toHaveBeenCalledWith('A');
    expect(context.wallet.screenshot).toHaveBeenCalledWith({ path: '/tmp/native-keyboard-failure.png' });
    expect(context.testInfo.attach).toHaveBeenCalledWith(
      expect.stringContaining('keyboard'),
      expect.objectContaining({ path: '/tmp/native-keyboard-failure.png', contentType: 'image/png' })
    );
  });

  it('fails on a zero-area field frame before typing', async () => {
    const zeroArea = { ...visible, fieldFrame: { x: 20, y: 120, width: 0, height: 48 } };
    const context = setup([zeroArea]);

    await expect(runNativeKeyboardJourney({ surface: 'android', ...context })).rejects.toThrow(
      /native keyboard geometry is incomplete/
    );
    expect(context.device.typeText).not.toHaveBeenCalled();
  });

  it('fails if the focused field is covered by the keyboard', async () => {
    const covered = { ...visible, keyboardTop: 140 };
    const context = setup([covered]);

    await expect(runNativeKeyboardJourney({ surface: 'ios', ...context })).rejects.toThrow(/above the keyboard/i);

    expect(context.device.typeText).not.toHaveBeenCalled();
    expect(context.wallet.screenshot).toHaveBeenCalled();
  });

  it('keeps the full __state timeout near the deadline so slow polls report missing text instead of 1ms timeout', async () => {
    jest.useFakeTimers();
    const context = setup([visible, visible, visible, hidden]);
    let calls = 0;
    context.page.send.mockImplementation(async (_d, _p, _cmd, _args, timeoutMs) => {
      calls += 1;
      if (timeoutMs !== undefined && timeoutMs < 15_000) {
        return { status: 'timeout', enqueuedAt: 1, deliveredAt: null } as CommandResult;
      }
      if (calls === 1) jest.setSystemTime(Date.now() + 29_999);
      return pageAnswer('Native typing');
    });

    const outcome = runNativeKeyboardJourney({ surface: 'android', ...context }).then(
      () => new Error('expected failure'),
      error => error
    );
    await jest.runAllTimersAsync();

    expect(await outcome).toMatchObject({
      message: expect.stringMatching(/native typing did not reach the focused dApp input/)
    });
    expect(context.page.send.mock.calls.every(call => (call[4] ?? 0) >= 15_000)).toBe(true);
  });

  it('returns false from iOS confirmKey when focus stays on Keyboard input without advancing inputValue', async () => {
    jest.useFakeTimers();
    const context = setup([visible, visible, visible, hidden]);
    const confirmResults: Array<boolean | void> = [];
    let delivered = '';
    context.device.typeText.mockImplementation(async (_device, _value, confirmKey) => {
      const first = await confirmKey?.('N');
      confirmResults.push(first);
      const second = await confirmKey?.('Na');
      confirmResults.push(second);
      if (second === false) {
        delivered = 'Na';
        confirmResults.push(await confirmKey?.('Na'));
      }
      delivered = 'Native typing 1837';
    });
    context.page.send.mockImplementation(async () => {
      if (context.device.typeText.mock.calls.length === 0) return pageAnswer('');
      if (confirmResults.length === 0) {
        delivered = 'N';
        return pageAnswer('N');
      }
      return pageAnswer(delivered);
    });

    const journey = runNativeKeyboardJourney({ surface: 'ios', ...context });
    await jest.runAllTimersAsync();
    await journey;

    expect(confirmResults).toEqual([true, false, true]);
  });

  it('waits past 4s up to 12s for slow iOS key delivery before returning false', async () => {
    jest.useFakeTimers();
    const context = setup([visible, visible, visible, hidden]);
    let typingStartedAt: number | undefined;
    let typed = '';
    let confirmResult: boolean | void = undefined;
    context.device.typeText.mockImplementation(async (_device, _value, confirmKey) => {
      typingStartedAt = Date.now();
      confirmResult = await confirmKey?.('N');
      typed = 'Native typing 1837';
    });
    context.page.send.mockImplementation(async () => {
      if (typingStartedAt === undefined) return pageAnswer('');
      if (typed) return pageAnswer(typed);
      return Date.now() - typingStartedAt >= 5_000 ? pageAnswer('N') : pageAnswer('');
    });

    const journey = runNativeKeyboardJourney({ surface: 'ios', ...context });
    await jest.runAllTimersAsync();
    await journey;

    expect(confirmResult).toBe(true);
  });

  it('returns false from iOS confirmKey only after waiting 12s', async () => {
    jest.useFakeTimers();
    const context = setup([visible, visible, visible, hidden]);
    let typingStartedAt: number | undefined;
    let elapsedWhenFalse = -1;
    let typed = '';
    let confirmResult: boolean | void = undefined;
    context.device.typeText.mockImplementation(async (_device, _value, confirmKey) => {
      typingStartedAt = Date.now();
      confirmResult = await confirmKey?.('N');
      elapsedWhenFalse = Date.now() - typingStartedAt;
      typed = 'Native typing 1837';
    });
    context.page.send.mockImplementation(async () => (typed ? pageAnswer(typed) : pageAnswer('')));

    const journey = runNativeKeyboardJourney({ surface: 'ios', ...context });
    await jest.runAllTimersAsync();
    await journey;

    expect(confirmResult).toBe(false);
    expect(elapsedWhenFalse).toBe(12_000);
  });

  it('checks iOS confirmKey immediately in one __state poll with no sleep when immediate is true', async () => {
    jest.useFakeTimers();
    const context = setup([visible, visible, visible, hidden]);
    let pollsDuringImmediate = 0;
    let elapsedDuringImmediate = 0;
    let immediateResults: Array<boolean | void> = [];
    let currentValue = 'N';
    let currentField: string | null = 'Keyboard input';
    let mismatchMessage = '';
    context.device.typeText.mockImplementation(async (_device, _value, confirmKey) => {
      expect(await confirmKey?.('N')).toBe(true);
      const beforeFalseAt = Date.now();
      const beforeFalse = context.page.send.mock.calls.length;
      const falseResult = await confirmKey?.('Na', { immediate: true });
      pollsDuringImmediate += context.page.send.mock.calls.length - beforeFalse;
      elapsedDuringImmediate += Date.now() - beforeFalseAt;
      currentValue = 'Na';
      const beforeTrueAt = Date.now();
      const beforeTrue = context.page.send.mock.calls.length;
      const trueResult = await confirmKey?.('Na', { immediate: true });
      pollsDuringImmediate += context.page.send.mock.calls.length - beforeTrue;
      elapsedDuringImmediate += Date.now() - beforeTrueAt;
      const beforeNextAt = Date.now();
      const beforeNext = context.page.send.mock.calls.length;
      const nextFalseResult = await confirmKey?.('Nat', { immediate: true });
      pollsDuringImmediate += context.page.send.mock.calls.length - beforeNext;
      elapsedDuringImmediate += Date.now() - beforeNextAt;
      immediateResults = [falseResult, trueResult, nextFalseResult];
      currentValue = 'Naa';
      await confirmKey?.('Nat', { immediate: true }).catch((error: unknown) => {
        mismatchMessage = error instanceof Error ? error.message : String(error);
      });
      currentValue = 'Na';
      currentField = null;
      await expect(confirmKey?.('Nat', { immediate: true })).rejects.toThrow(
        /native typing did not reach the focused dApp input/
      );
      currentField = 'Keyboard input';
      currentValue = 'Native typing 1837';
    });
    context.page.send.mockImplementation(async () =>
      context.device.typeText.mock.calls.length === 0 ? pageAnswer('') : pageAnswer(currentValue, currentField)
    );

    const journey = runNativeKeyboardJourney({ surface: 'ios', ...context });
    await jest.runAllTimersAsync();
    await journey;

    expect(immediateResults).toEqual([false, true, false]);
    expect(pollsDuringImmediate).toBe(3);
    expect(elapsedDuringImmediate).toBe(0);
    expect(mismatchMessage).toMatch(/native typing did not reach the focused dApp input/);
  });
});
