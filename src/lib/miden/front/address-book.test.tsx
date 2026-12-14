/* eslint-disable import/first */

import { act, renderHook } from '@testing-library/react';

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

beforeEach(() => {
  mockUpdateSettings.mockReset();
  mockUseFilteredContacts.mockReset();
});

describe('useContacts', () => {
  it('addContact appends a new contact when the address is unique', async () => {
    mockUseFilteredContacts.mockReturnValue({
      contacts: [{ name: 'Alice', address: 'addr-a' }],
      allContacts: [{ name: 'Alice', address: 'addr-a' }]
    });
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
    // Both existing cases compare identically-cased strings, so they pass under plain `===` too.
    // A checksummed `0x` address and its lowercase form are the same account, and this guard is
    // the only duplicate check on the send-flow add-contact sheet.
    const stored = { name: 'Alice', address: '0xabcdef0123456789abcdef0123456789abcdef01' };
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
    mockUseFilteredContacts.mockReturnValue({
      contacts: [{ name: 'Alice', address: 'addr-a' }],
      allContacts: [{ name: 'Alice', address: 'addr-a' }]
    });
    const { result } = renderHook(() => useContacts());
    await expect(result.current.addContact({ name: 'Alice2', address: 'addr-a' } as any)).rejects.toThrow();
    expect(mockUpdateSettings).not.toHaveBeenCalled();
  });

  it('removeContact filters by address', async () => {
    mockUseFilteredContacts.mockReturnValue({
      contacts: [
        { name: 'A', address: 'a' },
        { name: 'B', address: 'b' }
      ],
      allContacts: [
        { name: 'A', address: 'a' },
        { name: 'B', address: 'b' }
      ]
    });
    const { result } = renderHook(() => useContacts());
    await act(async () => {
      await result.current.removeContact('a');
    });
    expect(mockUpdateSettings).toHaveBeenCalledWith({
      contacts: [{ name: 'B', address: 'b' }]
    });
  });

  it('updateContact renames one contact and keeps the rest of it', async () => {
    mockUseFilteredContacts.mockReturnValue({
      contacts: [
        { name: 'A', address: 'a', addedAt: 1 },
        { name: 'B', address: '0xb', network: 'sepolia' }
      ],
      allContacts: []
    });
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
});
