import { act, renderHook } from '@testing-library/react';

import { useAmountKeyboardBar, type KeyboardBarItem } from './amount-keyboard-bar';

const mockShow = jest.fn();
const mockHide = jest.fn();
const mockIsIOS = jest.fn();
let mockTapListeners: Array<(data: { id: string }) => void> = [];

jest.mock('@capacitor/core', () => ({
  registerPlugin: () => ({
    show: (options: unknown) => mockShow(options),
    hide: () => mockHide(),
    addListener: (_event: string, listener: (data: { id: string }) => void) => {
      mockTapListeners.push(listener);
      return Promise.resolve({
        remove: () => {
          mockTapListeners = mockTapListeners.filter(fn => fn !== listener);
          return Promise.resolve();
        }
      });
    }
  })
}));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn() }));
jest.mock('lib/platform', () => ({ isIOS: () => mockIsIOS() }));

const ITEMS: KeyboardBarItem[] = [{ id: 'max', label: 'Max' }];
const ITEMS_2: KeyboardBarItem[] = [{ id: 'half', label: '50%' }];
const field = { current: document.createElement('div') };
const settle = () => act(async () => undefined);

/** Every value the hook returned, render by render: one wrong render is a visible flash. */
function track(initial: KeyboardBarItem[] | null) {
  const seen: boolean[] = [];
  const view = renderHook(
    ({ items }: { items: KeyboardBarItem[] | null }) => {
      const native = useAmountKeyboardBar(field, items, jest.fn());
      seen.push(native);
      return native;
    },
    { initialProps: { items: initial } }
  );
  return { ...view, seen };
}

beforeEach(() => {
  mockIsIOS.mockReturnValue(true);
  mockShow.mockReset().mockResolvedValue(undefined);
  mockHide.mockReset().mockResolvedValue(undefined);
  mockTapListeners = [];
  jest.clearAllMocks();
});

describe('useAmountKeyboardBar', () => {
  it('never hands the shortcuts back while the native row arrives or leaves', async () => {
    const { rerender, seen } = track(ITEMS);
    await settle();
    rerender({ items: null });
    await settle();

    expect(mockShow).toHaveBeenCalledWith({ items: ITEMS });
    expect(mockHide).toHaveBeenCalled();
    expect(seen).not.toContain(false);
  });

  it('takes the row away while a field outside its own has the keyboard, and brings it back after', async () => {
    const own = field.current.appendChild(document.createElement('input'));
    const other = document.createElement('input');
    document.body.append(field.current, other);
    const { seen } = track(ITEMS);
    await settle();

    act(() => own.focus());
    expect(mockHide).not.toHaveBeenCalled();
    act(() => other.focus());
    expect(mockHide).toHaveBeenCalledTimes(1);
    act(() => own.focus());
    await settle();

    expect(mockShow).toHaveBeenCalledTimes(2);
    expect(seen).not.toContain(false);
    field.current.remove();
    other.remove();
  });

  it('hands them back when the native row fails', async () => {
    mockShow.mockRejectedValue(new Error('not implemented'));
    const { result } = track(ITEMS);
    await settle();
    expect(result.current).toBe(false);
  });

  it('leaves them to the caller where the platform has no native row', async () => {
    mockIsIOS.mockReturnValue(false);
    const { seen } = track(ITEMS);
    await settle();
    expect(seen).not.toContain(true);
    expect(mockShow).not.toHaveBeenCalled();
  });

  it('fires hapticLight once when only one of two mounted hooks owns the bar', async () => {
    const { hapticLight } = jest.requireMock('lib/mobile/haptics') as { hapticLight: jest.Mock };
    const onActiveTap = jest.fn();
    const onInactiveTap = jest.fn();
    renderHook(() => useAmountKeyboardBar(field, null, onInactiveTap));
    renderHook(() => useAmountKeyboardBar(field, ITEMS, onActiveTap));
    await settle();

    expect(mockTapListeners).toHaveLength(1);
    act(() => mockTapListeners[0]?.({ id: 'max' }));

    expect(hapticLight).toHaveBeenCalledTimes(1);
    expect(onActiveTap).toHaveBeenCalledWith('max');
    expect(onInactiveTap).not.toHaveBeenCalled();
  });

  it('updates items in place without hiding first and stops retrying after a native failure', async () => {
    const { rerender } = track(ITEMS);
    await settle();
    rerender({ items: ITEMS_2 });
    await settle();

    expect(mockShow).toHaveBeenCalledTimes(2);
    expect(mockHide).not.toHaveBeenCalled();

    mockShow.mockRejectedValue(new Error('unavailable'));
    rerender({ items: ITEMS });
    await settle();
    rerender({ items: ITEMS_2 });
    await settle();

    expect(mockShow).toHaveBeenCalledTimes(3);
  });
});
