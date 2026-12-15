/* eslint-disable import/first */

import { act, renderHook, waitFor } from '@testing-library/react';

import { useWalletStore } from 'lib/store';

const mockUpdateSettings = jest.fn();

jest.mock('lib/miden/front', () => ({
  useMidenContext: () => ({ updateSettings: mockUpdateSettings })
}));

const mockUseFilteredContacts = jest.fn();
jest.mock('./use-filtered-contacts.hook', () => ({
  useFilteredContacts: () => mockUseFilteredContacts()
}));

jest.mock('lib/i18n', () => ({
  getMessage: (key: string) => key
}));

import { useContacts } from './address-book';

function seedContactsStore(
  contacts: Array<{ name: string; address: string; network?: string; addedAt?: number }>,
  accounts: Array<{ publicKey: string; name: string; isPublic: boolean }> = []
) {
  useWalletStore.setState({ settings: { contacts } as any, accounts: accounts as any });
}

beforeEach(() => {
  mockUpdateSettings.mockReset();
  mockUpdateSettings.mockImplementation(async (patch: { contacts?: any[] }) => {
    const current = useWalletStore.getState().settings;
    if (current && patch.contacts) {
      useWalletStore.setState({ settings: { ...current, contacts: patch.contacts } });
    }
  });
  mockUseFilteredContacts.mockReset();
  useWalletStore.setState({ settings: null, accounts: [] });
});

afterEach(() => {
  useWalletStore.setState({ settings: null, accounts: [] });
});

describe('useContacts', () => {
  it('addContact appends a new contact when the address is unique', async () => {
    const initial = [{ name: 'Alice', address: 'addr-a' }];
    seedContactsStore(initial);
    mockUseFilteredContacts.mockReturnValue({ contacts: initial, allContacts: initial });
    const { result } = renderHook(() => useContacts());
    await act(async () => {
      await result.current.addContact({ name: 'Bob', address: 'addr-b' } as any);
    });
    expect(mockUpdateSettings).toHaveBeenCalledWith({
      contacts: [
        { name: 'Bob', address: 'addr-b' },
        { name: 'Alice', address: 'addr-a' }
      ]
    });
  });

  it('addContact rejects a duplicate whose letter case differs, and does not write', async () => {
    const stored = { name: 'Alice', address: '0xabcdef0123456789abcdef0123456789abcdef01' };
    seedContactsStore([stored]);
    mockUseFilteredContacts.mockReturnValue({ contacts: [stored], allContacts: [stored] });
    const { result } = renderHook(() => useContacts());

    await act(async () => {
      await expect(
        result.current.addContact({ name: 'Bob', address: '0xABCDEF0123456789ABCDEF0123456789ABCDEF01' } as any)
      ).rejects.toThrow('contactWithTheSameAddressAlreadyExists');
    });
    expect(mockUpdateSettings).not.toHaveBeenCalled();
  });

  it('addContact rejects when the address already exists', async () => {
    const initial = [{ name: 'Alice', address: 'addr-a' }];
    seedContactsStore(initial);
    mockUseFilteredContacts.mockReturnValue({ contacts: initial, allContacts: initial });
    const { result } = renderHook(() => useContacts());
    await expect(result.current.addContact({ name: 'Alice2', address: 'addr-a' } as any)).rejects.toThrow();
    expect(mockUpdateSettings).not.toHaveBeenCalled();
  });

  it('throws Settings not loaded instead of falling back to render refs when store.settings is null', async () => {
    const stale = [{ name: 'Alice', address: 'addr-a' }];
    mockUseFilteredContacts.mockReturnValue({ contacts: stale, allContacts: stale });
    const { result } = renderHook(() => useContacts());
    await expect(result.current.addContact({ name: 'Bob', address: 'addr-b' } as any)).rejects.toThrow(
      'Settings not loaded'
    );
    expect(mockUpdateSettings).not.toHaveBeenCalled();
  });

  it('removeContact filters by address', async () => {
    const initial = [
      { name: 'A', address: 'a' },
      { name: 'B', address: 'b' }
    ];
    seedContactsStore(initial);
    mockUseFilteredContacts.mockReturnValue({ contacts: initial, allContacts: initial });
    const { result } = renderHook(() => useContacts());
    await act(async () => {
      await result.current.removeContact('a');
    });
    expect(mockUpdateSettings).toHaveBeenCalledWith({
      contacts: [{ name: 'B', address: 'b' }]
    });
  });

  it('updateContact renames one contact and keeps the rest of it', async () => {
    const initial = [
      { name: 'A', address: 'a', addedAt: 1 },
      { name: 'B', address: '0xb', network: 'sepolia' }
    ];
    seedContactsStore(initial);
    mockUseFilteredContacts.mockReturnValue({ contacts: initial, allContacts: [] });
    const { result } = renderHook(() => useContacts());
    await act(async () => {
      await result.current.updateContact('0xb', { name: 'Bea', network: 'sepolia' });
    });
    expect(mockUpdateSettings).toHaveBeenCalledWith({
      contacts: [
        { name: 'A', address: 'a', addedAt: 1 },
        { name: 'Bea', address: '0xb', network: 'sepolia' }
      ]
    });
  });

  it('getContact returns the matching contact or null', () => {
    mockUseFilteredContacts.mockReturnValue({
      contacts: [],
      allContacts: [{ name: 'A', address: 'a' }]
    });
    const { result } = renderHook(() => useContacts());
    expect(result.current.getContact('a')).toEqual({ name: 'A', address: 'a' });
    expect(result.current.getContact('missing')).toBeNull();
  });

  it('rejects bare, uniform-uppercase, and re-tagged Miden duplicates, resolves canonically in getContact, and preserves Solana case sensitivity', async () => {
    const owned = { name: 'Main', address: 'mtst1acc_qr7', accountInWallet: true };
    const sol = { name: 'Sol', address: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM' };
    const bad = { name: 'Bad', address: '_other' };
    seedContactsStore([sol, bad], [{ publicKey: owned.address, name: owned.name, isPublic: true }]);
    mockUseFilteredContacts.mockReturnValue({
      contacts: [sol, bad],
      allContacts: [owned, sol, bad]
    });
    const { result } = renderHook(() => useContacts());

    for (const candidate of ['mtst1acc', 'MTST1ACC', 'mtst1acc_other']) {
      await expect(result.current.addContact({ name: 'Dup', address: candidate } as any)).rejects.toThrow(
        'contactWithTheSameAddressAlreadyExists'
      );
    }
    expect(mockUpdateSettings).not.toHaveBeenCalled();

    expect(result.current.getContact('MTST1ACC')).toEqual(owned);
    expect(result.current.getContact('mtst1acc_other')).toEqual(owned);
    expect(result.current.getContact(' _tag1')).toBeNull();

    await act(async () => {
      await result.current.addContact({
        name: 'Sol2',
        address: '9WZDXWBBMKG8ZTBNMQUXVQRAYRZZDSGYDLVL9ZYTAWWM'
      } as any);
      await result.current.addContact({ name: 'TagOnly', address: ' _tag1' } as any);
    });
    expect(mockUpdateSettings).toHaveBeenCalledTimes(2);
  });

  const withWasmSpy = async (
    map: Record<string, string>,
    fn: (ctx: {
      setReady: (v: boolean) => void;
      readySpy: jest.SpyInstance;
      bech32Spy: jest.SpyInstance;
    }) => Promise<void>
  ) => {
    const sdk = require('@miden-sdk/miden-sdk/lazy');
    const { _resetCanonicalWalletAccountIdsForTest } = require('lib/miden/sdk/helpers');
    let ready = false;
    const bech32Spy = jest.spyOn(sdk.Address, 'fromBech32').mockImplementation(((a: string) => {
      if (!ready) throw new Error('WASM not ready');
      if (a in map) return { accountId: () => ({ toString: () => map[a] }) };
      throw new Error(`unexpected bech32: ${a}`);
    }) as never);
    const readySpy = jest.spyOn(sdk.MidenClient, 'ready');
    try {
      _resetCanonicalWalletAccountIdsForTest();
      await fn({ setReady: v => (ready = v), readySpy, bech32Spy });
    } finally {
      bech32Spy.mockRestore();
      readySpy.mockRestore();
      _resetCanonicalWalletAccountIdsForTest();
    }
  };

  it('awaits SDK WASM readiness in addContact and refreshes getContact when WASM initializes', async () => {
    const b32 = 'mtst1apfjwvs5f8mey5f6a6s5llnhp533fe5p';
    const alias = 'mtst1apfjwvs5f8mey5f6a6s5llnhp533fe5q';
    const hex = '0x000000000000000000000000000001';
    const stored = { name: 'Alice', address: b32 };
    seedContactsStore([stored]);
    await withWasmSpy({ [b32]: hex, [alias]: hex }, async ({ setReady, readySpy }) => {
      let resolveReady!: () => void;
      const readyPromise = new Promise<void>(r => {
        resolveReady = r;
      });
      readySpy.mockImplementation(() => readyPromise);
      mockUseFilteredContacts.mockReturnValue({ contacts: [stored], allContacts: [stored] });
      const { result } = renderHook(() => useContacts());
      expect(result.current.getContact(alias)).toBeNull();
      await act(async () => {
        setReady(true);
        resolveReady();
        await readyPromise;
      });
      await waitFor(() => expect(result.current.getContact(alias)).toEqual(stored));
      await expect(result.current.addContact({ name: 'DupAlias', address: alias } as any)).rejects.toThrow(
        'contactWithTheSameAddressAlreadyExists'
      );
      expect(readySpy).toHaveBeenCalled();
      expect(mockUpdateSettings).not.toHaveBeenCalled();
    });
  });

  it('reads live store state across async waits, strips owned aliases, trims addresses, and survives rerender during rejected updateSettings', async () => {
    const alice = { name: 'Alice', address: 'addr-a' };
    const carol = { name: 'Carol', address: 'addr-c' };
    const ownedB32 = 'mtst1apfjwvs5f8mey5f6a6s5llnhp533fe5p_qr7';
    const ownedHex = '0x000000000000000000000000000001';
    const ownedAcc = { publicKey: ownedB32, name: 'Main', isPublic: true };
    const staleAlias = { name: 'SelfHex', address: ownedHex };
    await withWasmSpy({ mtst1apfjwvs5f8mey5f6a6s5llnhp533fe5p: ownedHex }, async ({ setReady, readySpy }) => {
      let resolveReady!: () => void;
      const readyPromise = new Promise<void>(r => {
        resolveReady = r;
      });
      readySpy.mockImplementation(() => readyPromise);
      seedContactsStore([alice, staleAlias], [ownedAcc]);
      mockUseFilteredContacts.mockReturnValue({ contacts: [alice], allContacts: [alice] });
      const { result, rerender } = renderHook(() => useContacts());

      let pendingAdd!: Promise<void>;
      act(() => {
        pendingAdd = result.current.addContact({ name: 'Bob', address: '  addr-b  ' } as any);
      });
      seedContactsStore([alice, staleAlias, carol], [ownedAcc]);
      await act(async () => {
        setReady(true);
        resolveReady();
        await pendingAdd;
      });
      expect(mockUpdateSettings).toHaveBeenCalledWith({ contacts: [{ name: 'Bob', address: 'addr-b' }, alice, carol] });

      mockUpdateSettings.mockClear();
      let resolveDup!: () => void;
      readySpy.mockImplementation(
        () =>
          new Promise<void>(r => {
            resolveDup = r;
          })
      );
      seedContactsStore([alice], [ownedAcc]);
      let dupAdd!: Promise<void>;
      act(() => {
        dupAdd = result.current.addContact({ name: 'Dave', address: 'addr-d' } as any);
      });
      seedContactsStore([{ name: 'Dave', address: 'addr-d' }, alice], [ownedAcc]);
      resolveDup();
      await expect(dupAdd).rejects.toThrow('contactWithTheSameAddressAlreadyExists');
      expect(mockUpdateSettings).not.toHaveBeenCalled();
      readySpy.mockResolvedValue(undefined);

      seedContactsStore([alice]);
      const { updateContact: staleUpdate, removeContact: staleRemove } = result.current;
      seedContactsStore([alice, carol]);
      await act(async () => {
        await staleUpdate(' addr-a ', { name: 'Alice2' });
      });
      expect(mockUpdateSettings).toHaveBeenLastCalledWith({ contacts: [{ name: 'Alice2', address: 'addr-a' }, carol] });
      await act(async () => {
        await staleRemove(' addr-c ');
      });
      expect(mockUpdateSettings).toHaveBeenLastCalledWith({ contacts: [{ name: 'Alice2', address: 'addr-a' }] });

      // Rerender with stale hook props while updateSettings is pending and then rejects must not clobber store state.
      mockUpdateSettings.mockRejectedValueOnce(new Error('save failed'));
      const failingAdd = result.current.addContact({ name: 'Eve', address: 'addr-e' } as any);
      rerender();
      await expect(failingAdd).rejects.toThrow('save failed');
      await act(async () => {
        await result.current.addContact({ name: 'Eve', address: 'addr-e' } as any);
      });
      expect(mockUpdateSettings).toHaveBeenLastCalledWith({
        contacts: [
          { name: 'Eve', address: 'addr-e' },
          { name: 'Alice2', address: 'addr-a' }
        ]
      });
    });
  });

  it('updateContact and removeContact await SDK WASM readiness and match canonical variants while keeping exact fallback for empty-key addresses', async () => {
    const b32 = 'mtst1apfjwvs5f8mey5f6a6s5llnhp533fe5p';
    const tagged = `${b32}_qr7`;
    const hex = '0x000000000000000000000000000001';
    const evm = { name: 'Paul', address: '0xabcdef0123456789abcdef0123456789abcdef01', network: 'sepolia' };
    const sol = { name: 'Sol', address: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM' };
    const tagOnly = { name: 'TagOnly', address: '_tag1' };
    const spacedTag = { name: 'SpacedTag', address: ' _tag2 ' };
    const miden = { name: 'Alice', address: tagged, addedAt: 1 };

    await withWasmSpy({ [b32]: hex }, async ({ setReady, readySpy }) => {
      let resolveReady!: () => void;
      const readyPromise = new Promise<void>(r => {
        resolveReady = r;
      });
      readySpy.mockImplementation(() => readyPromise);

      seedContactsStore([miden, evm, sol, tagOnly, spacedTag]);
      mockUseFilteredContacts.mockReturnValue({
        contacts: [miden, evm, sol, tagOnly, spacedTag],
        allContacts: [miden, evm, sol, tagOnly, spacedTag]
      });
      const { result } = renderHook(() => useContacts());

      let pendingUpdate!: Promise<void>;
      act(() => {
        pendingUpdate = result.current.updateContact(`  ${hex}  `, { name: 'Alice Hex' });
      });
      await act(async () => {
        setReady(true);
        resolveReady();
        await readyPromise;
        await pendingUpdate;
      });
      expect(readySpy).toHaveBeenCalled();
      expect(mockUpdateSettings).toHaveBeenLastCalledWith({
        contacts: [{ name: 'Alice Hex', address: tagged, addedAt: 1 }, evm, sol, tagOnly, spacedTag]
      });

      await act(async () => {
        await result.current.updateContact('0XABCDEF0123456789ABCDEF0123456789ABCDEF01', {
          name: 'Paul Updated',
          network: 'ethereum'
        });
      });
      await expect(
        result.current.addContact({ name: 'DupTaggedHex', address: `${hex.toUpperCase()}_QR7` } as any)
      ).rejects.toThrow();
      await act(async () => {
        await result.current.updateContact(`${hex}_qr7`, { name: 'Alice Hex Tagged' });
      });
      expect(mockUpdateSettings).toHaveBeenLastCalledWith({
        contacts: [
          { name: 'Alice Hex Tagged', address: tagged, addedAt: 1 },
          { name: 'Paul Updated', address: evm.address, network: 'ethereum' },
          sol,
          tagOnly,
          spacedTag
        ]
      });

      // Solana addresses remain case-sensitive; wrong case does not remove Sol.
      await act(async () => {
        await result.current.removeContact('9WZDXWBBMKG8ZTBNMQUXVQRAYRZZDSGYDLVL9ZYTAWWM');
      });
      expect(useWalletStore.getState().settings?.contacts).toHaveLength(5);

      // Canonical Miden uppercase+retagged and empty-key exact trimmed removal succeed.
      await act(async () => {
        await result.current.removeContact(`${b32.toUpperCase()}_OTHER`);
        await result.current.removeContact(' _tag1 ');
        await result.current.removeContact('_tag2');
      });
      expect(mockUpdateSettings).toHaveBeenLastCalledWith({
        contacts: [{ name: 'Paul Updated', address: evm.address, network: 'ethereum' }, sol]
      });
    });
  });

  it('serializes concurrent contact writes so rejected optimistic updates neither persist nor taint rollback', async () => {
    const alice = { name: 'Alice', address: 'addr-a' };
    const bob = { name: 'Bob', address: 'addr-b' };
    const carol = { name: 'Carol', address: 'addr-c' };
    const dave = { name: 'Dave', address: 'addr-d' };

    const queue: Array<() => Promise<void>> = [];
    mockUpdateSettings.mockImplementation(async (patch: { contacts?: any[] }) => {
      const prev = useWalletStore.getState().settings;
      const optimistic = prev ? { ...prev, ...patch } : (patch as any);
      useWalletStore.setState({ settings: optimistic });
      try {
        const next = queue.shift();
        if (next) await next();
      } catch (err) {
        const current = useWalletStore.getState().settings;
        if (current && prev && current.contacts === optimistic.contacts) {
          useWalletStore.setState({ settings: { ...current, contacts: prev.contacts } as any });
        }
        throw err;
      }
    });

    seedContactsStore([alice, carol]);
    mockUseFilteredContacts.mockReturnValue({ contacts: [alice, carol], allContacts: [alice, carol] });
    const { result } = renderHook(() => useContacts());

    let rejectFirst: ((err: Error) => void) | undefined;
    queue.push(
      () =>
        new Promise<void>((_, rej) => {
          rejectFirst = rej;
        }),
      () => Promise.resolve()
    );

    let firstAdd!: Promise<void>;
    let concurrentRemove!: Promise<void>;
    act(() => {
      firstAdd = result.current.addContact(bob as any);
      concurrentRemove = result.current.removeContact('addr-c');
    });

    await waitFor(() => expect(rejectFirst).toBeDefined());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      rejectFirst!(new Error('first failed'));
      await expect(firstAdd).rejects.toThrow('first failed');
      await concurrentRemove;
    });
    expect(useWalletStore.getState().settings?.contacts).toEqual([alice]);

    // When two overlapping writes both reject, store state must roll back cleanly to the original list.
    mockUpdateSettings.mockClear();
    seedContactsStore([alice]);
    let rejectAdd1: ((err: Error) => void) | undefined;
    let rejectAdd2: ((err: Error) => void) | undefined;
    queue.push(
      () =>
        new Promise<void>((_, rej) => {
          rejectAdd1 = rej;
        }),
      () =>
        new Promise<void>((_, rej) => {
          rejectAdd2 = rej;
        })
    );

    let failed1!: Promise<void>;
    let failed2!: Promise<void>;
    act(() => {
      failed1 = result.current.addContact(bob as any);
      failed2 = result.current.addContact(dave as any);
    });
    await waitFor(() => expect(rejectAdd1).toBeDefined());
    await act(async () => {
      rejectAdd1!(new Error('fail-1'));
      await expect(failed1).rejects.toThrow('fail-1');
    });
    await waitFor(() => expect(rejectAdd2).toBeDefined());
    await act(async () => {
      rejectAdd2!(new Error('fail-2'));
      await expect(failed2).rejects.toThrow('fail-2');
    });
    expect(useWalletStore.getState().settings?.contacts).toEqual([alice]);
  });
});
