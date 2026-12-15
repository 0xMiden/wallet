import { useCallback } from 'react';

import { getMessage } from 'lib/i18n';
import { useMidenContext } from 'lib/miden/front';
import { filterWalletContacts, findContactByAddress, recipientKey } from 'lib/miden/transaction/recipient';
import { ensureSdkWasmReady } from 'lib/miden-chain/constants';
import { WalletContact } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

import { useFilteredContacts } from './use-filtered-contacts.hook';
import { useSdkWasmReady } from './use-sdk-wasm-ready';

export function useContacts() {
  const { updateSettings } = useMidenContext();
  const { allContacts } = useFilteredContacts();
  const wasmReady = useSdkWasmReady();

  const readFreshContacts = useCallback(() => {
    const { settings, accounts } = useWalletStore.getState();
    if (!settings) {
      throw new Error('Settings not loaded');
    }
    const { filteredSettingContacts, allContacts: liveAllContacts } = filterWalletContacts(
      settings.contacts ?? [],
      accounts
    );
    return {
      contacts: filteredSettingContacts,
      allContacts: liveAllContacts
    };
  }, []);

  const addContact = useCallback(
    async (cToAdd: WalletContact) => {
      await Promise.resolve(ensureSdkWasmReady?.()).catch(() => undefined);
      const { contacts: freshContacts, allContacts: freshAllContacts } = readFreshContacts();
      const trimmedAddress = cToAdd.address.trim();
      const candidate = trimmedAddress === cToAdd.address ? cToAdd : { ...cToAdd, address: trimmedAddress };
      const addressKey = recipientKey(trimmedAddress);
      const isDuplicate = addressKey
        ? findContactByAddress(freshAllContacts, trimmedAddress, c => c.address) !== undefined
        : freshAllContacts.some(c => c.address.trim() === trimmedAddress);
      if (isDuplicate) {
        throw new Error(getMessage('contactWithTheSameAddressAlreadyExists'));
      }
      await updateSettings({ contacts: [candidate, ...freshContacts] });
    },
    [readFreshContacts, updateSettings]
  );

  const updateContactsByAddress = useCallback(
    async (address: string, transform: (contacts: WalletContact[], trimmed: string) => WalletContact[]) => {
      const trimmed = address.trim();
      const { contacts: freshContacts } = readFreshContacts();
      await updateSettings({ contacts: transform(freshContacts, trimmed) });
    },
    [readFreshContacts, updateSettings]
  );

  const removeContact = useCallback(
    async (address: string) =>
      updateContactsByAddress(address, (list, trimmed) => list.filter(c => c.address.trim() !== trimmed)),
    [updateContactsByAddress]
  );

  // Only the name and a `0x` contact's network are editable: the address is the contact's identity.
  const updateContact = useCallback(
    async (address: string, changes: Pick<WalletContact, 'name' | 'network'>) =>
      updateContactsByAddress(address, (list, trimmed) =>
        list.map(c => (c.address.trim() === trimmed ? { ...c, ...changes } : c))
      ),
    [updateContactsByAddress]
  );

  const getContact = useCallback(
    (address: string) => {
      void wasmReady;
      return findContactByAddress(allContacts, address, c => c.address) ?? null;
    },
    [allContacts, wasmReady]
  );

  return {
    addContact,
    updateContact,
    removeContact,
    getContact
  };
}

export const CONTACT_FIELDS_TO_SEARCH = ['name', 'address'] as const;
