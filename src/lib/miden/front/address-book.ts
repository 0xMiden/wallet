import { useCallback } from 'react';

import { getMessage } from 'lib/i18n';
import { useMidenContext } from 'lib/miden/front';
import { recipientKey } from 'lib/miden/transaction/recipient';
import { WalletContact } from 'lib/shared/types';

import { useFilteredContacts } from './use-filtered-contacts.hook';

export function useContacts() {
  const { updateSettings } = useMidenContext();
  const { contacts, allContacts } = useFilteredContacts();

  const addContact = useCallback(
    async (cToAdd: WalletContact) => {
      const addressKey = cToAdd.address.trim() ? recipientKey(cToAdd.address) : '';
      const isDuplicate = addressKey
        ? allContacts.some(c => (c.address.trim() ? recipientKey(c.address) === addressKey : false))
        : allContacts.some(c => c.address.trim() === cToAdd.address.trim());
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
      const addressKey = address.trim() ? recipientKey(address) : '';
      return (
        (addressKey
          ? allContacts.find(c => (c.address.trim() ? recipientKey(c.address) === addressKey : false))
          : undefined) ?? null
      );
    },
    [allContacts]
  );

  return {
    addContact,
    updateContact,
    removeContact,
    getContact
  };
}

export const CONTACT_FIELDS_TO_SEARCH = ['name', 'address'] as const;
