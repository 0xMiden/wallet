import { useCallback, useRef } from 'react';

import { getMessage } from 'lib/i18n';
import { useMidenContext } from 'lib/miden/front';
import { sameWalletAccountId } from 'lib/miden/sdk/helpers';
import { filterWalletContacts, findContactByAddress, recipientKey } from 'lib/miden/transaction/recipient';
import { ensureSdkWasmReady } from 'lib/miden-chain/constants';
import { WalletContact } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

import { useFilteredContacts } from './use-filtered-contacts.hook';
import { useSdkWasmReady } from './use-sdk-wasm-ready';

export function useContacts() {
  const { updateSettings } = useMidenContext();
  const { contacts, allContacts } = useFilteredContacts();
  const wasmReady = useSdkWasmReady();
  const latestContactsRef = useRef(contacts);
  latestContactsRef.current = contacts;
  const latestAllContactsRef = useRef(allContacts);
  latestAllContactsRef.current = allContacts;

  const readFreshContacts = useCallback(() => {
    const store = useWalletStore.getState();
    if (store.settings) {
      const { filteredSettingContacts, allContacts: liveAllContacts } = filterWalletContacts(
        store.settings.contacts ?? [],
        store.accounts
      );
      return {
        contacts: filteredSettingContacts,
        allContacts: liveAllContacts,
        ownedAccounts: liveAllContacts.filter(c => c.accountInWallet)
      };
    }

    const ownedAccounts = latestAllContactsRef.current.filter(c => c.accountInWallet);
    const freshContacts =
      ownedAccounts.length > 0
        ? latestContactsRef.current.filter(
            contact => !ownedAccounts.some(acc => sameWalletAccountId(contact.address, acc.address))
          )
        : latestContactsRef.current;
    return {
      contacts: freshContacts,
      allContacts: [...freshContacts, ...ownedAccounts],
      ownedAccounts
    };
  }, []);

  const persistContacts = useCallback(
    async (nextContacts: WalletContact[], ownedAccounts: WalletContact[]) => {
      const prevContacts = latestContactsRef.current;
      const prevAllContacts = latestAllContactsRef.current;
      latestContactsRef.current = nextContacts;
      latestAllContactsRef.current = [...nextContacts, ...ownedAccounts];
      try {
        await updateSettings({ contacts: nextContacts });
      } catch (error) {
        if (latestContactsRef.current === nextContacts) {
          latestContactsRef.current = prevContacts;
          latestAllContactsRef.current = prevAllContacts;
        }
        throw error;
      }
    },
    [updateSettings]
  );

  const addContact = useCallback(
    async (cToAdd: WalletContact) => {
      await Promise.resolve(ensureSdkWasmReady?.()).catch(() => undefined);
      const { contacts: freshContacts, allContacts: freshAllContacts, ownedAccounts } = readFreshContacts();
      const trimmedAddress = cToAdd.address.trim();
      const candidate = trimmedAddress === cToAdd.address ? cToAdd : { ...cToAdd, address: trimmedAddress };
      const addressKey = recipientKey(trimmedAddress);
      const isDuplicate = addressKey
        ? findContactByAddress(freshAllContacts, trimmedAddress, c => c.address) !== undefined
        : freshAllContacts.some(c => c.address.trim() === trimmedAddress);
      if (isDuplicate) {
        throw new Error(getMessage('contactWithTheSameAddressAlreadyExists'));
      }
      await persistContacts([candidate, ...freshContacts], ownedAccounts);
    },
    [persistContacts, readFreshContacts]
  );

  const updateContactsByAddress = useCallback(
    async (address: string, transform: (contacts: WalletContact[], trimmed: string) => WalletContact[]) => {
      const trimmed = address.trim();
      const { contacts: freshContacts, ownedAccounts } = readFreshContacts();
      await persistContacts(transform(freshContacts, trimmed), ownedAccounts);
    },
    [persistContacts, readFreshContacts]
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
