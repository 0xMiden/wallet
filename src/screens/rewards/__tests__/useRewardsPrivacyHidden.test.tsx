import React, { Suspense } from 'react';

import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { mutate } from 'swr';

import { fetchFromStorage, inStorageTurn, onStorageChanged } from 'lib/miden/front/storage';
import { storageCleared } from 'lib/storage-cleared';

import { subscribeCommandPrivacyCommits, useCommandPrivacy } from '../../command/useCommandPrivacy';
import { useRewardsPrivacyHidden } from '../useRewardsPrivacyHidden';

const COMMAND_HIDE_BALANCES_KEY = 'command_hide_balances';

type StorageListener = (changes: Record<string, { newValue?: unknown }>, areaName: string) => void;

let mockIsExt = true;
const mockMemStore: Record<string, unknown> = {};
let gateGets = false;
let releaseGatedGet: ((items: Record<string, unknown>) => void) | undefined;
let holdSet: ((items: Record<string, unknown>) => Promise<void>) | undefined;
const extensionStorageListeners = new Set<StorageListener>();
let failStorageAttach = false;

jest.mock('lib/platform', () => ({
  isExtension: () => mockIsExt,
  isMobile: () => false
}));
jest.mock('webextension-polyfill', () => ({
  __esModule: true,
  default: {
    storage: {
      onChanged: {
        addListener: (listener: StorageListener) => {
          if (failStorageAttach) throw new Error('listener setup failed');
          extensionStorageListeners.add(listener);
        },
        removeListener: (listener: StorageListener) => {
          extensionStorageListeners.delete(listener);
        }
      }
    }
  }
}));
jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => ({
    get: (keys: string[]) => {
      if (gateGets) {
        gateGets = false;
        return new Promise(resolve => {
          releaseGatedGet = items => resolve(items);
        });
      }
      return Promise.resolve(Object.fromEntries(keys.filter(k => k in mockMemStore).map(k => [k, mockMemStore[k]])));
    },
    set: async (items: Record<string, unknown>) => {
      if (holdSet) {
        await holdSet(items);
        return;
      }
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
    inStorageTurn: jest.fn((...args: Parameters<typeof actual.inStorageTurn>) => actual.inStorageTurn(...args)),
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
    <>
      <button type="button" data-testid="command-privacy-toggle" onClick={() => void setHidden(true)}>
        Hide balances
      </button>
      <button type="button" data-testid="command-privacy-unhide" onClick={() => void setHidden(false)}>
        Show balances
      </button>
    </>
  );
}

function emitExtensionStorage(changes: Record<string, { newValue?: unknown }>) {
  extensionStorageListeners.forEach(listener => listener(changes, 'local'));
}

describe('useRewardsPrivacyHidden', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    mockIsExt = true;
    gateGets = false;
    releaseGatedGet = undefined;
    holdSet = undefined;
    failStorageAttach = false;
    extensionStorageListeners.clear();
    for (const key of Object.keys(mockMemStore)) delete mockMemStore[key];
    const actual = jest.requireActual<typeof import('lib/miden/front/storage')>('lib/miden/front/storage');
    jest.mocked(fetchFromStorage).mockImplementation((...args) => actual.fetchFromStorage(...args));
    jest.mocked(onStorageChanged).mockImplementation((...args) => actual.onStorageChanged(...args));
    // A suspense reader dedupes onto the previous test's fetch for SWR's dedupe window, and a
    // cache clear then discards that result, so the next mount stays on the fallback until it expires.
    await mutate(COMMAND_HIDE_BALANCES_KEY);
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
    let resolveAttached: ((ok: boolean) => void) | undefined;
    const attached = new Promise<boolean>(resolve => {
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
      resolveAttached?.(true);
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
    jest.mocked(onStorageChanged).mockReturnValueOnce(Object.assign(() => {}, { attached: Promise.resolve(true) }));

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
    jest.mocked(onStorageChanged).mockReturnValueOnce(Object.assign(() => {}, { attached: Promise.resolve(true) }));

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
      expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');

      await act(async () => {
        fireEvent.click(screen.getByTestId('command-privacy-unhide'));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByTestId('privacy-val')).toHaveTextContent('false');
    } finally {
      mockIsExt = true;
      delete mockMemStore[COMMAND_HIDE_BALANCES_KEY];
    }
  });

  it('stays masked when a cache-only false arrives while the stored true read is pending', async () => {
    const pending: Array<(value: boolean) => void> = [];
    jest.mocked(fetchFromStorage).mockImplementation(
      () =>
        new Promise(resolve => {
          pending.push(resolve);
        })
    );
    jest.mocked(onStorageChanged).mockReturnValue(Object.assign(() => {}, { attached: Promise.resolve(true) }));

    render(<Harness />);
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');
    await waitFor(() => expect(pending.length).toBeGreaterThan(0));

    await act(async () => {
      await mutate(COMMAND_HIDE_BALANCES_KEY, false, { revalidate: false });
    });
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');

    await act(async () => {
      pending.splice(0).forEach(resolve => resolve(true));
      await Promise.resolve();
    });
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');
  });

  it('keeps a Command hide when an older clear reread resolves absent or false', async () => {
    mockIsExt = false;
    mockMemStore[COMMAND_HIDE_BALANCES_KEY] = false;
    render(
      <Suspense fallback={null}>
        <Harness />
        <CommandPreferenceSetter />
      </Suspense>
    );
    await waitFor(() => expect(screen.getByTestId('privacy-val')).toHaveTextContent('false'));

    const finishHide = async () => {
      await act(async () => {
        fireEvent.click(screen.getByTestId('command-privacy-toggle'));
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    gateGets = true;
    storageCleared();
    await finishHide();
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');
    await act(async () => {
      releaseGatedGet?.({});
      await Promise.resolve();
    });
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');

    gateGets = true;
    storageCleared();
    await finishHide();
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');
    await act(async () => {
      releaseGatedGet?.({ [COMMAND_HIDE_BALANCES_KEY]: false });
      await Promise.resolve();
    });
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');
  });

  it('delivers a storage-clear reread to every mounted Rewards observer', async () => {
    mockIsExt = false;
    mockMemStore[COMMAND_HIDE_BALANCES_KEY] = true;
    render(
      <>
        <Harness />
        <Harness />
      </>
    );
    await waitFor(() => expect(fetchFromStorage).toHaveBeenCalledTimes(2));

    delete mockMemStore[COMMAND_HIDE_BALANCES_KEY];
    await act(async () => {
      storageCleared();
    });

    expect(screen.getAllByTestId('privacy-val').map(value => value.textContent)).toEqual(['false', 'false']);
  });

  it('lets a repeated committed hide supersede a stale pending unhide read', async () => {
    mockIsExt = false;
    mockMemStore[COMMAND_HIDE_BALANCES_KEY] = true;
    const resolvers: Array<(value: boolean) => void> = [];
    // useStorage reads through the module-local fetch, so every mocked call is the Rewards read.
    jest.mocked(fetchFromStorage).mockImplementation(
      () =>
        new Promise(resolve => {
          resolvers.push(resolve);
        })
    );

    render(
      <Suspense fallback={null}>
        <Harness />
        <CommandPreferenceSetter />
      </Suspense>
    );
    await waitFor(() => expect(resolvers.length).toBeGreaterThan(0));
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');
    const stale = resolvers.slice();

    await act(async () => {
      fireEvent.click(screen.getByTestId('command-privacy-toggle'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      stale.forEach(resolve => resolve(false));
      await Promise.resolve();
    });
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');
  });

  it('serializes a Command hide behind a pending unhide', async () => {
    mockIsExt = false;
    mockMemStore[COMMAND_HIDE_BALANCES_KEY] = false;
    let releaseOlder: (() => void) | undefined;
    holdSet = async items => {
      if (releaseOlder === undefined && items[COMMAND_HIDE_BALANCES_KEY] === false) {
        await new Promise<void>(resolve => {
          releaseOlder = () => {
            Object.assign(mockMemStore, items);
            resolve();
          };
        });
        return;
      }
      Object.assign(mockMemStore, items);
    };

    render(
      <Suspense fallback={null}>
        <Harness />
        <CommandPreferenceSetter />
      </Suspense>
    );
    await waitFor(() => expect(screen.getByTestId('privacy-val')).toHaveTextContent('false'));

    fireEvent.click(screen.getByTestId('command-privacy-unhide'));
    await waitFor(() => expect(releaseOlder).toBeDefined());
    await act(async () => {
      fireEvent.click(screen.getByTestId('command-privacy-toggle'));
    });
    expect(mockMemStore[COMMAND_HIDE_BALANCES_KEY]).toBe(false);
    await act(async () => {
      releaseOlder?.();
    });
    await waitFor(() => expect(mockMemStore[COMMAND_HIDE_BALANCES_KEY]).toBe(true));
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');
  });

  it('ignores an older Command unhide that completes after a newer committed hide', async () => {
    mockIsExt = false;
    mockMemStore[COMMAND_HIDE_BALANCES_KEY] = true;
    let startOlder!: () => void;
    const olderStarted = new Promise<void>(resolve => {
      startOlder = resolve;
    });
    let releaseOlder!: () => void;
    const olderReleased = new Promise<void>(resolve => {
      releaseOlder = resolve;
    });
    holdSet = async items => {
      Object.assign(mockMemStore, items);
      if (items[COMMAND_HIDE_BALANCES_KEY] === false) {
        startOlder();
        await olderReleased;
      }
    };
    jest
      .mocked(inStorageTurn)
      .mockImplementationOnce((_key, operation) => operation())
      .mockImplementationOnce((_key, operation) => operation());
    const { result } = renderHook(() => useCommandPrivacy(), { wrapper: Suspense });
    render(<Harness />);
    await waitFor(() => expect(result.current?.[0]).toBe(true));
    await waitFor(() => expect(fetchFromStorage).toHaveBeenCalledWith(COMMAND_HIDE_BALANCES_KEY));
    const [, setHidden] = result.current;
    const onCommit = jest.fn();
    const unsubscribe = subscribeCommandPrivacyCommits(onCommit);

    try {
      const older = setHidden(false);
      await olderStarted;
      expect(mockMemStore[COMMAND_HIDE_BALANCES_KEY]).toBe(false);
      await act(async () => {
        await setHidden(true);
      });
      expect(mockMemStore[COMMAND_HIDE_BALANCES_KEY]).toBe(true);
      expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');

      await act(async () => {
        releaseOlder();
        await older;
      });
      expect(mockMemStore[COMMAND_HIDE_BALANCES_KEY]).toBe(true);
      expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');
      expect(onCommit.mock.calls).toEqual([[expect.objectContaining({ hidden: true })]]);
    } finally {
      releaseOlder();
      unsubscribe();
    }
  });

  it('stays masked when extension listener setup fails, then unhides after reattachment', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockMemStore[COMMAND_HIDE_BALANCES_KEY] = false;
    failStorageAttach = true;
    try {
      render(<Harness />);
      expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');
      await waitFor(() => expect(warn).toHaveBeenCalled());
      expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');
      expect(fetchFromStorage).not.toHaveBeenCalled();

      failStorageAttach = false;
      await waitFor(() => expect(screen.getByTestId('privacy-val')).toHaveTextContent('false'));
    } finally {
      warn.mockRestore();
      failStorageAttach = false;
    }
  });

  it('lets a committed extension hide win over a pending initial read', async () => {
    let resolveInitial: ((value: boolean) => void) | undefined;
    jest.mocked(fetchFromStorage).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveInitial = resolve;
        })
    );

    render(<Harness />);
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');
    await waitFor(() => expect(fetchFromStorage).toHaveBeenCalledTimes(1));

    act(() => {
      emitExtensionStorage({ [COMMAND_HIDE_BALANCES_KEY]: { newValue: true } });
    });
    await act(async () => {
      resolveInitial?.(false);
      await Promise.resolve();
    });
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');
  });
});
