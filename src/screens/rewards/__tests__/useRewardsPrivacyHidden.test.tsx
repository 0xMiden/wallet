import React, { Suspense } from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { mutate } from 'swr';

import { fetchFromStorage, onStorageChanged } from 'lib/miden/front/storage';

import { useCommandPrivacy } from '../../command/useCommandPrivacy';
import { useRewardsPrivacyHidden } from '../useRewardsPrivacyHidden';

const COMMAND_HIDE_BALANCES_KEY = 'command_hide_balances';

let mockIsExt = true;
const mockMemStore: Record<string, unknown> = {};
jest.mock('lib/platform', () => ({
  isExtension: () => mockIsExt,
  isMobile: () => false
}));
jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => ({
    get: async (keys: string[]) =>
      Object.fromEntries(keys.filter(k => k in mockMemStore).map(k => [k, mockMemStore[k]])),
    set: async (items: Record<string, unknown>) => {
      Object.assign(mockMemStore, items);
    }
  })
}));
jest.mock('lib/miden/front/storage', () => {
  const actual = jest.requireActual<typeof import('lib/miden/front/storage')>('lib/miden/front/storage');
  return {
    ...actual,
    fetchFromStorage: jest.fn((...args: Parameters<typeof actual.fetchFromStorage>) =>
      actual.fetchFromStorage(...args)
    ),
    onStorageChanged: jest.fn((...args: Parameters<typeof actual.onStorageChanged>) => actual.onStorageChanged(...args))
  };
});

function Harness() {
  const hidden = useRewardsPrivacyHidden();
  return <div data-testid="privacy-val">{String(hidden)}</div>;
}

function CommandPreferenceSetter() {
  const [, setHidden] = useCommandPrivacy();
  return (
    <button type="button" data-testid="command-privacy-toggle" onClick={() => void setHidden(true)}>
      Toggle privacy
    </button>
  );
}

describe('useRewardsPrivacyHidden', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    await mutate(COMMAND_HIDE_BALANCES_KEY, undefined, { revalidate: false });
  });

  it('masks while unresolved, reads initial value non-suspendingly, and subscribes to storage changes', async () => {
    let listener: ((val: boolean) => void) | undefined;
    const unsubscribe = jest.fn();
    let resolveInitial: ((val: boolean | null) => void) | undefined;
    jest.mocked(fetchFromStorage).mockImplementationOnce(
      () =>
        new Promise<boolean | null>(resolve => {
          resolveInitial = resolve;
        })
    );
    jest.mocked(onStorageChanged).mockImplementationOnce((_key, cb) => {
      listener = cb as (val: boolean) => void;
      return unsubscribe;
    });

    const { unmount } = render(<Harness />);
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');

    await act(async () => {
      resolveInitial?.(false);
      await Promise.resolve();
    });
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('false');

    act(() => {
      listener?.(true);
    });
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');

    act(() => {
      listener?.(false);
    });
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('false');

    unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('fails closed (true) when storage throws synchronously or rejects asynchronously', async () => {
    jest.mocked(fetchFromStorage).mockImplementationOnce(() => {
      throw new Error('storage down');
    });
    jest.mocked(onStorageChanged).mockReturnValueOnce(() => {});

    const vSync = render(<Harness />);
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');
    vSync.unmount();

    await mutate(COMMAND_HIDE_BALANCES_KEY, undefined, { revalidate: false });
    jest.mocked(fetchFromStorage).mockResolvedValueOnce(false);
    jest.mocked(onStorageChanged).mockImplementationOnce(() => {
      throw new Error('listener down');
    });
    const vListenerFail = render(<Harness />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');
    vListenerFail.unmount();

    await mutate(COMMAND_HIDE_BALANCES_KEY, undefined, { revalidate: false });
    jest.mocked(fetchFromStorage).mockReset();
    jest.mocked(fetchFromStorage).mockRejectedValueOnce(new Error('read rejected'));
    jest.mocked(onStorageChanged).mockReturnValueOnce(() => {});
    render(<Harness />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');
    const actualStorage = jest.requireActual<typeof import('lib/miden/front/storage')>('lib/miden/front/storage');
    jest.mocked(fetchFromStorage).mockImplementation((...args) => actualStorage.fetchFromStorage(...args));
    jest.mocked(onStorageChanged).mockImplementation((...args) => actualStorage.onStorageChanged(...args));
  });

  it('awaits extension listener attachment before reading and ignores late initial reads after an event', async () => {
    let resolveAttached: (() => void) | undefined;
    const attached = new Promise<void>(resolve => {
      resolveAttached = resolve;
    });
    let listener: ((val: boolean) => void) | undefined;
    let resolveInitial: ((val: boolean | null) => void) | undefined;

    jest.mocked(onStorageChanged).mockImplementationOnce((_key, cb) => {
      listener = cb as (val: boolean) => void;
      return Object.assign(() => {}, { attached });
    });
    jest.mocked(fetchFromStorage).mockImplementationOnce(
      () =>
        new Promise<boolean | null>(resolve => {
          resolveInitial = resolve;
        })
    );

    render(<Harness />);
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');
    expect(fetchFromStorage).not.toHaveBeenCalled();

    await act(async () => {
      resolveAttached?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchFromStorage).toHaveBeenCalledTimes(1);

    act(() => {
      listener?.(true);
    });
    await act(async () => {
      resolveInitial?.(false);
      await Promise.resolve();
    });
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');
  });

  it('ignores a stale unhidden privacy cache while loading the stored setting', async () => {
    await mutate(COMMAND_HIDE_BALANCES_KEY, false, { revalidate: false });
    let resolveInitial!: (value: boolean) => void;
    jest.mocked(fetchFromStorage).mockImplementationOnce(
      () =>
        new Promise<boolean>(resolve => {
          resolveInitial = resolve;
        })
    );
    jest.mocked(onStorageChanged).mockReturnValueOnce(Object.assign(() => {}, { attached: Promise.resolve() }));

    render(<Harness />);
    await waitFor(() => expect(fetchFromStorage).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');

    await act(async () => {
      resolveInitial(true);
    });
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');
  });

  it('honors a stored unhide even when the privacy cache still says hidden', async () => {
    await mutate(COMMAND_HIDE_BALANCES_KEY, true, { revalidate: false });
    jest.mocked(fetchFromStorage).mockResolvedValueOnce(false);
    jest.mocked(onStorageChanged).mockReturnValueOnce(Object.assign(() => {}, { attached: Promise.resolve() }));

    render(<Harness />);
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');
    await waitFor(() => expect(screen.getByTestId('privacy-val')).toHaveTextContent('false'));
  });

  it('updates mounted Rewards consumers when Command putToStorage toggles off-extension', async () => {
    mockIsExt = false;
    mockMemStore[COMMAND_HIDE_BALANCES_KEY] = false;
    try {
      render(
        <Suspense fallback={null}>
          <Harness />
          <CommandPreferenceSetter />
        </Suspense>
      );
      await waitFor(() => expect(screen.getByTestId('privacy-val')).toHaveTextContent('false'));

      await act(async () => {
        fireEvent.click(screen.getByTestId('command-privacy-toggle'));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');

      await act(async () => {
        await mutate(COMMAND_HIDE_BALANCES_KEY, null, { revalidate: false });
      });
      expect(screen.getByTestId('privacy-val')).toHaveTextContent('false');
    } finally {
      mockIsExt = true;
      delete mockMemStore[COMMAND_HIDE_BALANCES_KEY];
    }
  });
});
