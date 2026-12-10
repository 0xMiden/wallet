/* eslint-disable import/first */

import React from 'react';

import { act, render, waitFor } from '@testing-library/react';

const _g = globalThis as any;
_g.__providerTest = {
  isExtension: false,
  ready: true,
  getMidenClientCalls: 0,
  backgroundLockRenders: 0,
  backgroundLockMounted: false
};

// Read while the provider's imports load, which runs before the state above is assigned.
jest.mock('lib/platform', () => ({
  isExtension: () => (globalThis as any).__providerTest?.isExtension ?? false,
  isMobile: () => (globalThis as any).__providerTest?.isMobile ?? false,
  isDesktop: () => false
}));

jest.mock('lib/lock-up/BackgroundLockManager', () => ({
  BackgroundLockManager: () => {
    React.useEffect(() => {
      (globalThis as any).__providerTest.backgroundLockMounted = true;
      return () => {
        (globalThis as any).__providerTest.backgroundLockMounted = false;
      };
    }, []);
    (globalThis as any).__providerTest.backgroundLockRenders++;
    return null;
  }
}));

jest.mock('../sdk/miden-client', () => ({
  getMidenClient: async () => {
    (globalThis as any).__providerTest.getMidenClientCalls++;
    return {};
  }
}));

jest.mock('lib/store/WalletStoreProvider', () => ({
  WalletStoreProvider: ({ children }: any) => <>{children}</>
}));

jest.mock('lib/miden/front/client', () => ({
  MidenContextProvider: ({ children }: any) => <>{children}</>,
  useMidenContext: () => ({ ready: (globalThis as any).__providerTest.ready })
}));

jest.mock('./assets', () => ({
  ALL_TOKENS_BASE_METADATA_STORAGE_KEY: 'tokens_base_metadata',
  TokensMetadataProvider: ({ children }: any) => <>{children}</>
}));

jest.mock('lib/fiat-currency', () => ({
  FIAT_CURRENCY_STORAGE_KEY: 'fiat_currency',
  FiatCurrencyProvider: ({ children }: any) => <>{children}</>
}));

type PreloadOptions = { onSettled?: (key: string) => void };
const mockPreloadStorage = jest.fn((_keys: string[], _options?: PreloadOptions) => Promise.resolve());
jest.mock('./storage', () => ({
  preloadStorage: (keys: string[], options?: PreloadOptions) => mockPreloadStorage(keys, options)
}));

jest.mock('lib/prices', () => ({
  PriceProvider: () => <div data-testid="price-provider" />
}));

jest.mock('components/NoteToastProvider', () => ({
  NoteToastProvider: () => null
}));

jest.mock('./useSyncTrigger', () => ({
  useSyncTrigger: jest.fn()
}));

jest.mock('./NativeNoteAutoConsumeManager', () => ({
  NativeNoteAutoConsumeManager: () => null
}));
jest.mock('lib/badges/BadgeIssuanceManager', () => ({ BadgeIssuanceManager: () => null }));
jest.mock('lib/miden/activity/BridgeIntentWatcher', () => ({ BridgeIntentWatcher: () => null }));

jest.mock('lib/miden-chain/native-asset', () => ({
  primeNativeAssetId: jest.fn()
}));

jest.mock('lib/remote-config/runtime', () => ({ followEffectiveNetwork: jest.fn() }));

// The provider gates its children on WASM readiness via
// ensureSdkWasmReady(); resolve immediately in jsdom (no WASM here),
// keep the real constants for everything else.
jest.mock('lib/miden-chain/constants', () => ({
  ...jest.requireActual('lib/miden-chain/constants'),
  ensureSdkWasmReady: jest.fn(() => Promise.resolve())
}));

jest.mock('lib/miden/portfolio-observations', () => {
  const actual = jest.requireActual<typeof import('lib/miden/portfolio-observations')>(
    'lib/miden/portfolio-observations'
  );
  return { ...actual, prunePortfolioObservations: jest.fn(actual.prunePortfolioObservations) };
});

import {
  prunePortfolioObservations,
  readPortfolioObservations,
  recordPortfolioObservation
} from 'lib/miden/portfolio-observations';
import { portfolioObservations } from 'lib/miden/repo';
import { WalletStatus, type WalletAccount } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { WalletType } from 'screens/onboarding/types';

import { MidenProvider, STORAGE_PRELOAD_BUDGET_MS } from './provider';

beforeEach(() => {
  _g.__providerTest.isExtension = false;
  _g.__providerTest.ready = true;
  _g.__providerTest.getMidenClientCalls = 0;
  _g.__providerTest.backgroundLockRenders = 0;
  mockPreloadStorage.mockClear();
  jest.mocked(prunePortfolioObservations).mockClear();
  useWalletStore.setState({ status: WalletStatus.Idle, accounts: [] });
});

describe('MidenProvider', () => {
  it('prunes only on a ready authoritative account list, not loading or network-filtered views', async () => {
    const scope = { accountId: 'account-retired', network: 'testnet', rpcUrl: 'https://node-a' };
    const capturedAt = Math.floor(Date.now() / 900_000) * 900_000;
    await recordPortfolioObservation({
      ...scope,
      currency: 'USD',
      bucket: capturedAt,
      capturedAt,
      value: '1',
      coverage: 'complete',
      coverageKey: 'priced:a'
    });
    useWalletStore.setState({ status: WalletStatus.Idle, accounts: [] });
    const root = render(
      <MidenProvider>
        <div>child</div>
      </MidenProvider>
    );
    await root.findByText('child');
    expect(await readPortfolioObservations(scope, 0)).toHaveLength(1);
    const account = (publicKey: string): WalletAccount => ({
      publicKey,
      name: publicKey,
      isPublic: false,
      type: WalletType.OnChain,
      hdIndex: 0,
      authScheme: 'falcon'
    });
    act(() =>
      useWalletStore.setState({
        status: WalletStatus.Ready,
        accounts: [account('account-retired'), account('account-kept')]
      })
    );
    await waitFor(() => expect(prunePortfolioObservations).toHaveBeenCalledTimes(1));
    expect(await readPortfolioObservations(scope, 0)).toHaveLength(1);
    act(() => useWalletStore.setState({ accounts: [account('account-kept'), account('account-retired')] }));
    expect(prunePortfolioObservations).toHaveBeenCalledTimes(1);
    act(() => useWalletStore.setState({ accounts: [account('account-kept')] }));
    await waitFor(async () => expect(await readPortfolioObservations(scope, 0)).toHaveLength(0));
    root.unmount();
    await portfolioObservations.clear();
  });
  it('renders children inside the provider tree (ready)', async () => {
    const { findByText } = render(
      <MidenProvider>
        <div>child-content</div>
      </MidenProvider>
    );
    // The provider renders null until the ensureSdkWasmReady() gate
    // resolves (one microtask with the mock) — await the appearance.
    expect(await findByText('child-content')).toBeDefined();
  });

  it('renders children when not ready (skips token providers)', async () => {
    _g.__providerTest.ready = false;
    const { findByText } = render(
      <MidenProvider>
        <div>child-not-ready</div>
      </MidenProvider>
    );
    expect(await findByText('child-not-ready')).toBeDefined();
  });

  it('mounts the background lock manager only while the wallet is ready', async () => {
    _g.__providerTest.ready = false;
    const notReady = render(
      <MidenProvider>
        <div>locked-child</div>
      </MidenProvider>
    );
    await notReady.findByText('locked-child');
    expect(_g.__providerTest.backgroundLockRenders).toBe(0);
    notReady.unmount();

    _g.__providerTest.ready = true;
    const ready = render(
      <MidenProvider>
        <div>ready-child</div>
      </MidenProvider>
    );
    await ready.findByText('ready-child');
    expect(_g.__providerTest.backgroundLockRenders).toBeGreaterThan(0);
  });

  it('unmounts the background lock manager when the wallet stops being ready', async () => {
    const view = render(
      <MidenProvider>
        <div>flip-child</div>
      </MidenProvider>
    );
    await view.findByText('flip-child');
    expect(_g.__providerTest.backgroundLockMounted).toBe(true);

    _g.__providerTest.ready = false;
    view.rerender(
      <MidenProvider>
        <div>flip-child</div>
      </MidenProvider>
    );
    await waitFor(() => expect(_g.__providerTest.backgroundLockMounted).toBe(false));
  });

  it('eagerly initializes the Miden client on non-extension', async () => {
    _g.__providerTest.isExtension = false;
    render(
      <MidenProvider>
        <div>x</div>
      </MidenProvider>
    );
    // Wait for the readiness gate (loadEndpointOverrides + ensureSdkWasmReady)
    // to resolve and the dependent getMidenClient() effect to fire.
    await waitFor(() => expect(_g.__providerTest.getMidenClientCalls).toBeGreaterThan(0));
  });

  it('skips Miden client initialization on extension', async () => {
    _g.__providerTest.isExtension = true;
    const { findByText } = render(
      <MidenProvider>
        <div>x</div>
      </MidenProvider>
    );
    // Wait for the readiness gate to resolve (children render) before
    // asserting the client was never initialized.
    await findByText('x');
    expect(_g.__providerTest.getMidenClientCalls).toBe(0);
  });

  it('preloads the storage keys the ready-only providers read, before the wallet is ready', () => {
    _g.__providerTest.ready = false;
    render(
      <MidenProvider>
        <div>x</div>
      </MidenProvider>
    );
    expect(mockPreloadStorage).toHaveBeenCalledTimes(1);
    expect(mockPreloadStorage).toHaveBeenCalledWith(
      [
        'tokens_base_metadata',
        'fiat_currency',
        'last_shown_changelog_version',
        'network_id',
        'wallet_badges:v1:mainnet',
        'wallet_badges_seen:v1:mainnet',
        'seed_backup_required_v1',
        'wallet_prompts_v1',
        'command_hide_balances'
      ],
      expect.objectContaining({ onSettled: expect.any(Function) })
    );
  });

  it('renders nothing until the storage preload settles', async () => {
    const { ensureSdkWasmReady } = jest.requireMock('lib/miden-chain/constants');
    ensureSdkWasmReady.mockClear();
    jest.useFakeTimers();
    try {
      let settle!: () => void;
      mockPreloadStorage.mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            settle = resolve;
          })
      );
      const { queryByText, getByText } = render(
        <MidenProvider>
          <div>x</div>
        </MidenProvider>
      );
      // Everything but the preload has had its chance; the budget is one millisecond away.
      await act(() => jest.advanceTimersByTimeAsync(STORAGE_PRELOAD_BUDGET_MS - 1));
      expect(ensureSdkWasmReady).toHaveBeenCalledTimes(1);
      expect(queryByText('x')).toBeNull();
      await act(async () => settle());
      expect(getByText('x')).toBeDefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('warns about no budget when the preload settles in time', async () => {
    jest.useFakeTimers();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { getByText } = render(
        <MidenProvider>
          <div>x</div>
        </MidenProvider>
      );
      await act(() => jest.advanceTimersByTimeAsync(STORAGE_PRELOAD_BUDGET_MS));
      expect(getByText('x')).toBeDefined();
      expect(warn.mock.calls.filter(([message]) => String(message).includes('still pending'))).toHaveLength(0);
    } finally {
      warn.mockRestore();
      jest.useRealTimers();
    }
  });

  describe('when the storage preload never settles', () => {
    let warn: jest.SpyInstance;
    const budgetWarnings = () => warn.mock.calls.filter(([message]) => String(message).includes('still pending'));

    beforeEach(() => {
      jest.useFakeTimers();
      warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      mockPreloadStorage.mockImplementationOnce(() => new Promise<void>(() => {}));
    });

    afterEach(() => {
      warn.mockRestore();
      jest.useRealTimers();
    });

    it('names the keys still pending when the budget runs out', async () => {
      // Every key but the network id settles; the budget warning names only that one.
      // Replace the never-settling preload queued above, keeping the default for later tests.
      mockPreloadStorage.mockReset();
      mockPreloadStorage.mockImplementation(() => Promise.resolve());
      mockPreloadStorage.mockImplementationOnce((keys, options) => {
        keys.filter(key => key !== 'network_id').forEach(key => options?.onSettled?.(key));
        return new Promise<void>(() => {});
      });
      render(
        <MidenProvider>
          <div>x</div>
        </MidenProvider>
      );
      await act(() => jest.advanceTimersByTimeAsync(STORAGE_PRELOAD_BUDGET_MS));
      expect(budgetWarnings()).toEqual([[expect.stringMatching(/still pending .*: network_id$/)]]);
    });

    it('renders after the preload budget, and says so', async () => {
      const { queryByText, getByText } = render(
        <MidenProvider>
          <div>x</div>
        </MidenProvider>
      );
      await act(() => jest.advanceTimersByTimeAsync(STORAGE_PRELOAD_BUDGET_MS - 1));
      expect(queryByText('x')).toBeNull();
      await act(() => jest.advanceTimersByTimeAsync(1));
      expect(getByText('x')).toBeDefined();
      expect(budgetWarnings()).toHaveLength(1);
    });

    it('leaves no budget warning behind once unmounted', async () => {
      const { unmount } = render(
        <MidenProvider>
          <div>x</div>
        </MidenProvider>
      );
      unmount();
      await act(() => jest.advanceTimersByTimeAsync(STORAGE_PRELOAD_BUDGET_MS));
      expect(budgetWarnings()).toHaveLength(0);
    });
  });

  it('still renders when the storage preload fails, and logs the failure', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const failure = new Error('storage unavailable');
      mockPreloadStorage.mockImplementationOnce(() => Promise.reject(failure));
      const { findByText } = render(
        <MidenProvider>
          <div>x</div>
        </MidenProvider>
      );
      expect(await findByText('x')).toBeDefined();
      expect(warn).toHaveBeenCalledWith('[MidenProvider] storage preload failed:', failure);
    } finally {
      warn.mockRestore();
    }
  });

  it('mounts PriceProvider while the wallet is still locked, so its fetch starts before unlock', async () => {
    _g.__providerTest.ready = false;
    const { findByTestId } = render(
      <MidenProvider>
        <div>x</div>
      </MidenProvider>
    );
    expect(await findByTestId('price-provider')).toBeDefined();
  });

  it('preloads command_hide_balances before rendering wallet children', async () => {
    const { findByText } = render(
      <MidenProvider>
        <div>preloaded-child</div>
      </MidenProvider>
    );
    expect(await findByText('preloaded-child')).toBeDefined();
    expect(mockPreloadStorage).toHaveBeenCalledWith(
      expect.arrayContaining(['command_hide_balances']),
      expect.any(Object)
    );
  });
});
