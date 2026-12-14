import { useCallback } from 'react';

import { getMessage } from 'lib/i18n';
import { useMidenContext } from 'lib/miden/front';
import { findContactByAddress, recipientKey } from 'lib/miden/transaction/recipient';
import { ensureSdkWasmReady } from 'lib/miden-chain/constants';
import { WalletContact } from 'lib/shared/types';

import { useFilteredContacts } from './use-filtered-contacts.hook';
import { useSdkWasmReady } from './use-sdk-wasm-ready';

export function useContacts() {
  const { updateSettings } = useMidenContext();
  const { contacts, allContacts } = useFilteredContacts();
  const wasmReady = useSdkWasmReady();

  const addContact = useCallback(
    async (cToAdd: WalletContact) => {
      await Promise.resolve(ensureSdkWasmReady?.()).catch(() => undefined);
      const addressKey = recipientKey(cToAdd.address);
      const trimmedAddress = cToAdd.address.trim();
      const isDuplicate = addressKey
        ? findContactByAddress(allContacts, cToAdd.address, c => c.address) !== undefined
        : allContacts.some(c => c.address.trim() === trimmedAddress);
      if (isDuplicate) {
        throw new Error(getMessage('contactWithTheSameAddressAlreadyExists'));
      }
      await updateSettings({
        contacts: [cToAdd, ...contacts]
      });
    },
    [contacts, allContacts, updateSettings]
  );

  const removeContact = useCallback(
    async (address: string) =>
      await updateSettings({
        contacts: contacts.filter(c => c.address !== address)
      }),
    [contacts, updateSettings]
  );

  // Only the name and a `0x` contact's network are editable: the address is the contact's identity.
  const updateContact = useCallback(
    async (address: string, changes: Pick<WalletContact, 'name' | 'network'>) =>
      await updateSettings({
        contacts: contacts.map(c => (c.address === address ? { ...c, ...changes } : c))
      }),
    [contacts, updateSettings]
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
