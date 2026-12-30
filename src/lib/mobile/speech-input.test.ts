import { act, renderHook } from '@testing-library/react';

import { useSpeechInput } from './speech-input';

const mockStart = jest.fn();
const mockStop = jest.fn().mockResolvedValue(undefined);
const mockCancel = jest.fn().mockResolvedValue(undefined);
const mockAddListener = jest.fn().mockResolvedValue({ remove: jest.fn().mockResolvedValue(undefined) });

jest.mock('@capacitor/core', () => ({
  registerPlugin: () => ({
    start: (...args: unknown[]) => mockStart(...args),
    stop: (...args: unknown[]) => mockStop(...args),
    cancel: (...args: unknown[]) => mockCancel(...args),
    addListener: (...args: unknown[]) => mockAddListener(...args)
  })
}));
jest.mock('lib/platform', () => ({ ...jest.requireActual('lib/platform'), isIOS: () => true }));
jest.mock('lib/i18n/core', () => ({ getCurrentLocale: () => 'en' }));

describe('useSpeechInput', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('ignores concurrent start calls while a start request is already pending', async () => {
    let resolveStart: () => void = () => {};
    mockStart.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveStart = resolve;
        })
    );
    const { result } = renderHook(() => useSpeechInput(true, jest.fn()));

    let first: Promise<void>;
    let second: Promise<void>;
    act(() => {
      first = result.current.start();
      second = result.current.start();
    });
    expect(mockStart).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveStart();
      await Promise.all([first!, second!]);
    });
    expect(result.current.listening).toBe(true);
    expect(result.current.error).toBeNull();
  });

  it('treats CANCELLED rejections as benign without setting an error', async () => {
    mockStart.mockRejectedValueOnce({ code: 'CANCELLED', message: 'Listening was cancelled' });
    const { result } = renderHook(() => useSpeechInput(true, jest.fn()));

    await act(async () => {
      await result.current.start();
    });

    expect(result.current.listening).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('ignores late start resolution after deactivation', async () => {
    let resolveStart: () => void = () => {};
    mockStart.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveStart = resolve;
        })
    );
    const { result, rerender } = renderHook(({ active }) => useSpeechInput(active, jest.fn()), {
      initialProps: { active: true }
    });

    let pending: Promise<void>;
    act(() => {
      pending = result.current.start();
    });
    rerender({ active: false });

    await act(async () => {
      resolveStart();
      await pending!;
    });
    expect(result.current.listening).toBe(false);
    expect(result.current.error).toBeNull();
  });
});
