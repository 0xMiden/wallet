import { act, renderHook, waitFor } from '@testing-library/react';

import { putToStorage, rereadStorageCache } from 'lib/miden/front/storage';

import { HIDE_BALANCES_STORAGE_KEY, REDACTED_AMOUNT_TEXT, formatPrivateAmount, useHideBalances } from './hooks';

const memStore = new Map<string, unknown>();

jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  isExtension: () => false,
  isDesktop: () => true,
  isMobile: () => false
}));

jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => ({
    get: async (keys: string[]) => {
      const out: Record<string, unknown> = {};
      for (const k of keys) if (memStore.has(k)) out[k] = memStore.get(k);
      return out;
    },
    set: async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) memStore.set(k, v);
    },
    remove: async (keys: string[]) => {
      for (const k of keys) memStore.delete(k);
    },
    clear: async () => memStore.clear()
  })
}));

jest.mock('screens/perps/usePerpsRuntime', () => ({
  usePerpsRuntime: jest.fn()
}));

jest.mock('screens/predictions/usePredictionsRuntime', () => ({
  usePredictionsRuntime: jest.fn()
}));

describe('markets privacy hook', () => {
  beforeEach(async () => {
    memStore.clear();
    await rereadStorageCache();
  });

  it('reads command_hide_balances without suspending and updates reactively', async () => {
    await putToStorage(HIDE_BALANCES_STORAGE_KEY, true);
    const { result } = renderHook(() => useHideBalances());

    await waitFor(() => expect(result.current).toBe(true));
    expect(formatPrivateAmount('$1,234.56', result.current)).toBe(REDACTED_AMOUNT_TEXT);

    await act(async () => {
      await putToStorage(HIDE_BALANCES_STORAGE_KEY, false);
    });
    await waitFor(() => expect(result.current).toBe(false));
    expect(formatPrivateAmount('$1,234.56', result.current)).toBe('$1,234.56');
  });
});
