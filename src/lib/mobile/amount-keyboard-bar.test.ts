import { act, renderHook } from '@testing-library/react';

import { useAmountKeyboardBar, type KeyboardBarItem } from './amount-keyboard-bar';

const mockShow = jest.fn();
const mockHide = jest.fn();
const mockIsIOS = jest.fn();

jest.mock('@capacitor/core', () => ({
  registerPlugin: () => ({
    show: (options: unknown) => mockShow(options),
    hide: () => mockHide(),
    addListener: () => Promise.resolve({ remove: () => Promise.resolve() })
  })
}));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn() }));
jest.mock('lib/platform', () => ({ isIOS: () => mockIsIOS() }));

const ITEMS: KeyboardBarItem[] = [{ id: 'max', label: 'Max' }];
const settle = () => act(async () => undefined);

/** Every value the hook returned, render by render: one wrong render is a visible flash. */
function track(initial: KeyboardBarItem[] | null) {
  const seen: boolean[] = [];
  const view = renderHook(
    ({ items }: { items: KeyboardBarItem[] | null }) => {
      const native = useAmountKeyboardBar(items, jest.fn());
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
});
