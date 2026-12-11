import { act, renderHook } from '@testing-library/react';

import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { BridgeConfig } from 'lib/remote-config/schema';

import {
  DEPOSIT_MODE_STORAGE_KEY,
  type DepositMode,
  type DepositModeConfig,
  resolveDepositMode,
  useDepositMode,
  useDepositModeSetting
} from './deposit-mode';

const CONFIG: BridgeConfig = {
  network: 'testnet',
  version: 1,
  'bridge-providers': { epoch: {}, agglayer: {}, usdcx: {} },
  supportedEvmChains: {},
  features: { earn: false, nearIntents: false }
};

const snapshotOf = (deposit: DepositModeConfig | undefined): BridgeConfigSnapshot => ({
  network: 'testnet',
  status: 'ready',
  config: deposit === undefined ? CONFIG : { ...CONFIG, deposit },
  derived: null,
  lastFetch: null
});

// A small store in place of the runtime, so a test can publish a new snapshot to a mounted hook.
let mockSnapshot: BridgeConfigSnapshot = snapshotOf(undefined);
const mockConfigListeners = new Set<() => void>();
jest.mock('lib/remote-config/use-feature-availability', () => {
  const { useSyncExternalStore } = jest.requireActual('react');
  const subscribe = (listener: () => void) => {
    mockConfigListeners.add(listener);
    return () => mockConfigListeners.delete(listener);
  };
  return { useBridgeConfigSnapshot: () => useSyncExternalStore(subscribe, () => mockSnapshot) };
});

function publish(deposit: DepositModeConfig | undefined) {
  mockSnapshot = snapshotOf(deposit);
  mockConfigListeners.forEach(listener => listener());
}

const SELECTABLE: DepositModeConfig = { defaultMode: 'connect-wallet', userSelectable: true };

beforeEach(() => {
  localStorage.clear();
  mockSnapshot = snapshotOf(undefined);
});

describe('resolveDepositMode', () => {
  const modes: DepositMode[] = ['connect-wallet', 'deposit-address'];

  it.each(modes)("takes the user's choice %s while the setting is selectable", userChoice => {
    for (const defaultMode of modes) {
      expect(
        resolveDepositMode({ config: { defaultMode, userSelectable: true }, userChoice, relayAvailable: true })
      ).toBe(userChoice);
    }
  });

  it.each(modes)('takes the default %s while the user made no choice', defaultMode => {
    expect(
      resolveDepositMode({ config: { defaultMode, userSelectable: true }, userChoice: undefined, relayAvailable: true })
    ).toBe(defaultMode);
  });

  it.each(modes)("ignores the user's choice %s while the setting is not selectable", userChoice => {
    for (const defaultMode of modes) {
      expect(
        resolveDepositMode({ config: { defaultMode, userSelectable: false }, userChoice, relayAvailable: true })
      ).toBe(defaultMode);
    }
  });

  it('falls back to connect-wallet when the relay is not available', () => {
    expect(
      resolveDepositMode({
        config: { defaultMode: 'deposit-address', userSelectable: false },
        userChoice: undefined,
        relayAvailable: false
      })
    ).toBe('connect-wallet');
    expect(resolveDepositMode({ config: SELECTABLE, userChoice: 'deposit-address', relayAvailable: false })).toBe(
      'connect-wallet'
    );
  });

  it('keeps connect-wallet when the relay is not available', () => {
    expect(
      resolveDepositMode({
        config: { defaultMode: 'deposit-address', userSelectable: true },
        userChoice: 'connect-wallet',
        relayAvailable: false
      })
    ).toBe('connect-wallet');
  });
});

describe('useDepositModeSetting', () => {
  it('is hidden with the default mode while the document has no deposit section', () => {
    const { result } = renderHook(() => useDepositModeSetting());
    expect(result.current.visible).toBe(false);
    expect(result.current.mode).toBe('connect-wallet');
  });

  it('stores nothing until the user changes the setting', () => {
    publish({ defaultMode: 'deposit-address', userSelectable: true });
    const { result } = renderHook(() => useDepositModeSetting());
    expect(result.current.visible).toBe(true);
    expect(result.current.mode).toBe('deposit-address');
    expect(localStorage.getItem(DEPOSIT_MODE_STORAGE_KEY)).toBeNull();
  });

  it('stores the mode, not a boolean, and re-renders with it', () => {
    publish(SELECTABLE);
    const { result } = renderHook(() => useDepositModeSetting());

    act(() => result.current.setMode('deposit-address'));
    expect(localStorage.getItem(DEPOSIT_MODE_STORAGE_KEY)).toBe('deposit-address');
    expect(result.current.mode).toBe('deposit-address');

    act(() => result.current.setMode('connect-wallet'));
    expect(localStorage.getItem(DEPOSIT_MODE_STORAGE_KEY)).toBe('connect-wallet');
    expect(result.current.mode).toBe('connect-wallet');
  });

  it('applies a new document default to a user who did not select a mode', () => {
    publish(SELECTABLE);
    const { result } = renderHook(() => useDepositModeSetting());
    expect(result.current.mode).toBe('connect-wallet');

    act(() => publish({ defaultMode: 'deposit-address', userSelectable: true }));
    expect(result.current.mode).toBe('deposit-address');
  });

  it('reads a stored value that is not a mode as unset', () => {
    localStorage.setItem(DEPOSIT_MODE_STORAGE_KEY, 'true');
    publish({ defaultMode: 'deposit-address', userSelectable: true });
    const { result } = renderHook(() => useDepositModeSetting());
    expect(result.current.mode).toBe('deposit-address');
  });

  it('keeps the stored choice while the setting is not selectable', () => {
    localStorage.setItem(DEPOSIT_MODE_STORAGE_KEY, 'deposit-address');
    publish({ defaultMode: 'connect-wallet', userSelectable: false });
    const { result } = renderHook(() => useDepositModeSetting());
    expect(result.current.visible).toBe(false);
    expect(localStorage.getItem(DEPOSIT_MODE_STORAGE_KEY)).toBe('deposit-address');

    act(() => publish(SELECTABLE));
    expect(result.current.visible).toBe(true);
    expect(result.current.mode).toBe('deposit-address');
  });
});

describe('useDepositMode', () => {
  it('uses connect-wallet while the document has no deposit section', () => {
    const { result } = renderHook(() => useDepositMode(true));
    expect(result.current).toBe('connect-wallet');
  });

  it("follows the stored choice and the document's config", () => {
    publish(SELECTABLE);
    const { result } = renderHook(() => useDepositMode(true));
    expect(result.current).toBe('connect-wallet');

    // The setting hook writes through the shared setting, which tells every reader.
    const setting = renderHook(() => useDepositModeSetting());
    act(() => setting.result.current.setMode('deposit-address'));
    expect(result.current).toBe('deposit-address');

    // The document stops the choice: the default applies again.
    act(() => publish({ defaultMode: 'connect-wallet', userSelectable: false }));
    expect(result.current).toBe('connect-wallet');
  });

  it('falls back to connect-wallet without the relay', () => {
    publish({ defaultMode: 'deposit-address', userSelectable: false });
    const { result, rerender } = renderHook(({ relay }) => useDepositMode(relay), { initialProps: { relay: true } });
    expect(result.current).toBe('deposit-address');

    rerender({ relay: false });
    expect(result.current).toBe('connect-wallet');
  });
});
