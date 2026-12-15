/* eslint-disable import/first */

import { act, renderHook, waitFor } from '@testing-library/react';

const mockUpdateSettings = jest.fn();
const mockUseSettings = jest.fn();
const mockUseAllAccounts = jest.fn();

jest.mock('./client', () => ({
  useMidenContext: () => ({ updateSettings: mockUpdateSettings })
}));

jest.mock('./ready', () => ({
  useSettings: () => mockUseSettings(),
  useAllAccounts: () => mockUseAllAccounts()
}));

import { activityCounterpartyNames } from 'app/templates/history/activityGroups';
import { useWalletStore } from 'lib/store';

import { useActivityContacts, useFilteredContacts } from './use-filtered-contacts.hook';

beforeEach(() => {
  mockUpdateSettings.mockReset();
  mockUseSettings.mockReset();
  mockUseAllAccounts.mockReset();
  useWalletStore.setState({ settings: null, accounts: [] });
});

afterEach(() => {
  useWalletStore.setState({ settings: null, accounts: [] });
});

describe('useFilteredContacts', () => {
  it('returns the saved contacts and merges in account-derived contacts', () => {
    mockUseSettings.mockReturnValue({
      contacts: [{ name: 'Alice', address: 'addr-a' }]
    });
    mockUseAllAccounts.mockReturnValue([{ publicKey: 'acc-1', name: 'Account 1', isPublic: true }]);
    const { result } = renderHook(() => useFilteredContacts());
    expect(result.current.contacts).toEqual([{ name: 'Alice', address: 'addr-a' }]);
    expect(result.current.allContacts.some(c => c.address === 'addr-a')).toBe(true);
    expect(result.current.allContacts.some(c => c.address === 'acc-1')).toBe(true);
  });

  it('handles missing contacts list (defaults to empty array)', () => {
    mockUseSettings.mockReturnValue({});
    mockUseAllAccounts.mockReturnValue([]);
    const { result } = renderHook(() => useFilteredContacts());
    expect(result.current.contacts).toEqual([]);
    expect(result.current.allContacts).toEqual([]);
  });

  it('strips contact addresses that collide with account addresses', () => {
    const initialContacts = [
      { name: 'Alice', address: 'addr-a' },
      { name: 'Self', address: 'acc-1' }
    ];
    const accounts = [{ publicKey: 'acc-1', name: 'Account 1', isPublic: true }];
    useWalletStore.setState({ settings: { contacts: initialContacts } as any, accounts: accounts as any });
    mockUseSettings.mockReturnValue({ contacts: initialContacts });
    mockUseAllAccounts.mockReturnValue(accounts);
    const { result } = renderHook(() => useFilteredContacts());
    const selfMatches = result.current.allContacts.filter(c => c.address === 'acc-1');
    expect(selfMatches.length).toBe(1);
    expect(selfMatches[0]!.accountInWallet).toBe(true);
    expect(mockUpdateSettings).toHaveBeenCalledWith({ contacts: [{ name: 'Alice', address: 'addr-a' }] });
  });

  it('strips bare, uniform-uppercase, and re-tagged Miden duplicates of owned accounts from contacts and allContacts', () => {
    const initialContacts = [
      { name: 'Bare', address: 'mtst1acc' },
      { name: 'Upper', address: 'MTST1ACC' },
      { name: 'Retagged', address: 'mtst1acc_other' },
      { name: 'External', address: '0xext' }
    ];
    const accounts = [{ publicKey: 'mtst1acc_qr7', name: 'Account 1', isPublic: true }];
    useWalletStore.setState({ settings: { contacts: initialContacts } as any, accounts: accounts as any });
    mockUseSettings.mockReturnValue({ contacts: initialContacts });
    mockUseAllAccounts.mockReturnValue(accounts);
    const { result } = renderHook(() => useFilteredContacts());
    expect(result.current.contacts).toEqual([{ name: 'External', address: '0xext' }]);
    expect(result.current.allContacts).toEqual([
      { name: 'External', address: '0xext' },
      { address: 'mtst1acc_qr7', name: 'Account 1', accountInWallet: true, isPublic: true }
    ]);
    expect(mockUpdateSettings).toHaveBeenCalledWith({
      contacts: [{ name: 'External', address: '0xext' }]
    });
  });

  it('recomputes hex vs bech32 owned-account deduplication once SDK WASM becomes ready', async () => {
    const sdk = require('@miden-sdk/miden-sdk/lazy');
    const { _resetCanonicalWalletAccountIdsForTest } = require('lib/miden/sdk/helpers');
    const ownedBase = 'mtst1apfjwvs5f8mey5f6a6s5llnhp533fe5p';
    const ownedHex = '0x000000000000000000000000000001';
    let wasmReady = false;
    let resolveReady!: () => void;
    const readyPromise = new Promise<void>(r => {
      resolveReady = r;
    });
    const fromBech32Spy = jest.spyOn(sdk.Address, 'fromBech32').mockImplementation(((a: string) => {
      if (!wasmReady) throw new Error('WASM not ready');
      if (a === ownedBase) return { accountId: () => ({ toString: () => ownedHex }) };
      throw new Error(`unexpected bech32: ${a}`);
    }) as never);
    const readySpy = jest.spyOn(sdk.MidenClient, 'ready').mockImplementation(() => readyPromise);
    try {
      _resetCanonicalWalletAccountIdsForTest();
      const initialContacts = [{ name: 'Owned Hex', address: ownedHex }];
      const accounts = [{ publicKey: `${ownedBase}_qr7`, name: 'Account 1', isPublic: true }];
      useWalletStore.setState({ settings: { contacts: initialContacts } as any, accounts: accounts as any });
      mockUseSettings.mockReturnValue({ contacts: initialContacts });
      mockUseAllAccounts.mockReturnValue(accounts);
      const { result } = renderHook(() => useFilteredContacts());
      expect(result.current.contacts).toEqual([{ name: 'Owned Hex', address: ownedHex }]);
      await act(async () => {
        wasmReady = true;
        resolveReady();
        await readyPromise;
      });
      await waitFor(() => expect(result.current.contacts).toEqual([]));
      expect(mockUpdateSettings).toHaveBeenCalledWith({ contacts: [] });
    } finally {
      fromBech32Spy.mockRestore();
      readySpy.mockRestore();
      _resetCanonicalWalletAccountIdsForTest();
    }
  });

  it('reads live store contacts in effect without clobbering concurrent writes and skips self-heal when store.settings is null', async () => {
    const acc = { publicKey: 'acc-1', name: 'Account 1', isPublic: true };
    const concurrent = { name: 'Concurrent', address: 'addr-concurrent' };
    const staleAndSelf = [
      { name: 'Alice', address: 'addr-a' },
      { name: 'Self', address: 'acc-1' }
    ];
    mockUpdateSettings.mockRejectedValueOnce(new Error('ipc failed'));
    mockUseSettings.mockReturnValue({ contacts: staleAndSelf });
    mockUseAllAccounts.mockReturnValue([acc]);

    // When store.settings is unseeded (null), the self-heal effect skips writing instead of using render-time contacts.
    renderHook(() => useFilteredContacts());
    await act(async () => undefined);
    expect(mockUpdateSettings).not.toHaveBeenCalled();

    useWalletStore.setState({ settings: { contacts: [concurrent] } as any, accounts: [acc] as any });
    renderHook(() => useFilteredContacts());
    await act(async () => undefined);
    expect(mockUpdateSettings).not.toHaveBeenCalled();

    const withSelf = [concurrent, { name: 'Self', address: 'acc-1' }];
    useWalletStore.setState({ settings: { contacts: withSelf } as any });
    mockUseSettings.mockReturnValue({ contacts: withSelf });
    renderHook(() => useFilteredContacts());
    await act(async () => undefined);
    expect(mockUpdateSettings).toHaveBeenCalledWith({ contacts: [concurrent] });
  });

  it('recomputes useActivityContacts once SDK WASM becomes ready without changing contacts or writing settings', async () => {
    const sdk = require('@miden-sdk/miden-sdk/lazy');
    const { _resetCanonicalWalletAccountIdsForTest } = require('lib/miden/sdk/helpers');
    const savedBase = 'mtst1apfjwvs5f8mey5f6a6s5llnhp533fe5p';
    const savedHex = '0x000000000000000000000000000001';
    const ownBase = 'mtst1apfjwvs5f8mey5f6a6s5llnhp533fe5q';
    const ownHex = '0x000000000000000000000000000002';
    let wasmReady = false;
    let resolveReady!: () => void;
    const readyPromise = new Promise<void>(r => {
      resolveReady = r;
    });
    const fromBech32Spy = jest.spyOn(sdk.Address, 'fromBech32').mockImplementation(((a: string) => {
      if (!wasmReady) throw new Error('WASM not ready');
      if (a === savedBase) return { accountId: () => ({ toString: () => savedHex }) };
      if (a === ownBase) return { accountId: () => ({ toString: () => ownHex }) };
      throw new Error(`unexpected bech32: ${a}`);
    }) as never);
    const readySpy = jest.spyOn(sdk.MidenClient, 'ready').mockImplementation(() => readyPromise);
    try {
      _resetCanonicalWalletAccountIdsForTest();
      const stableSettings = { contacts: [{ name: 'Alice', address: `${savedBase}_qr7` }] };
      const stableAccounts = [{ publicKey: `${ownBase}_qr7`, name: 'My account', isPublic: true }];
      mockUseSettings.mockReturnValue(stableSettings);
      mockUseAllAccounts.mockReturnValue(stableAccounts);

      const { result } = renderHook(() => {
        const list = useActivityContacts();
        return { list, nameOf: require('react').useMemo(() => activityCounterpartyNames(list), [list]) };
      });
      expect(result.current.nameOf(savedHex)).toBeUndefined();
      expect(result.current.nameOf(ownHex)).toBeUndefined();

      await act(async () => {
        wasmReady = true;
        resolveReady();
        await readyPromise;
      });

      await waitFor(() => expect(result.current.nameOf(savedHex)).toBe('Alice'));
      expect(result.current.nameOf(ownHex)).toBe('My account');
      expect(mockUpdateSettings).not.toHaveBeenCalled();
    } finally {
      fromBech32Spy.mockRestore();
      readySpy.mockRestore();
      _resetCanonicalWalletAccountIdsForTest();
    }
  });
});
