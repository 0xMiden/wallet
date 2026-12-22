import { useCallback } from 'react';

import { getMessage } from 'lib/i18n';
import { useMidenContext } from 'lib/miden/front';
import { filterWalletContacts, findContactByAddress, matchContactAddress } from 'lib/miden/transaction/recipient';
import { ensureSdkWasmReady } from 'lib/miden-chain/constants';
import { WalletContact } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

import { serializeContactMutation } from './contact-mutation-queue';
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
    (cToAdd: WalletContact) =>
      serializeContactMutation(async () => {
        await Promise.resolve(ensureSdkWasmReady?.()).catch(() => undefined);
        const { contacts: freshContacts, allContacts: freshAllContacts } = readFreshContacts();
        const trimmedAddress = cToAdd.address.trim();
        const candidate = trimmedAddress === cToAdd.address ? cToAdd : { ...cToAdd, address: trimmedAddress };
        const isDuplicate = freshAllContacts.some(matchContactAddress(trimmedAddress, c => c.address));
        if (isDuplicate) {
          throw new Error(getMessage('contactWithTheSameAddressAlreadyExists'));
        }
        await updateSettings({ contacts: [candidate, ...freshContacts] });
      }),
    [readFreshContacts, updateSettings]
  );

  const updateContactsByAddress = useCallback(
    async (
      address: string,
      transform: (contacts: WalletContact[], isMatch: (contact: WalletContact) => boolean) => WalletContact[]
    ) =>
      serializeContactMutation(async () => {
        await Promise.resolve(ensureSdkWasmReady?.()).catch(() => undefined);
        const isMatch = matchContactAddress<WalletContact>(address, c => c.address);
        const { contacts: freshContacts } = readFreshContacts();
        await updateSettings({ contacts: transform(freshContacts, isMatch) });
      }),
    [readFreshContacts, updateSettings]
  );

  const removeContact = useCallback(
    async (address: string) => updateContactsByAddress(address, (list, isMatch) => list.filter(c => !isMatch(c))),
    [updateContactsByAddress]
  );

  // Only the name and a `0x` contact's network are editable: the address is the contact's identity.
  const updateContact = useCallback(
    async (address: string, changes: Pick<WalletContact, 'name' | 'network'>) =>
      updateContactsByAddress(address, (list, isMatch) => list.map(c => (isMatch(c) ? { ...c, ...changes } : c))),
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
