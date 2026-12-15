import { useEffect, useMemo } from 'react';

import { accountContactsFrom, filterWalletContacts } from 'lib/miden/transaction/recipient';
import type { WalletContact } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

import { useMidenContext } from './client';
import { serializeContactMutation } from './contact-mutation-queue';
import { useAllAccounts, useSettings } from './ready';
import { useSdkWasmReady } from './use-sdk-wasm-ready';

let failedPrune: {
  contacts: readonly WalletContact[];
  accounts: readonly unknown[];
  filteredLength: number;
} | null = null;

/** Saved contacts, then own accounts. Activity reads names here and never writes settings. */
export function useActivityContacts(): WalletContact[] {
  const { contacts } = useSettings();
  const accounts = useAllAccounts();
  const wasmReady = useSdkWasmReady();
  return useMemo(() => {
    void wasmReady;
    return [...(contacts ?? []), ...accountContactsFrom(accounts)];
  }, [contacts, accounts, wasmReady]);
}

export function useFilteredContacts() {
  const { updateSettings } = useMidenContext();

  const settings = useSettings();
  const settingContacts = useMemo(() => settings.contacts ?? [], [settings.contacts]);

  const accounts = useAllAccounts();
  const wasmReady = useSdkWasmReady();

  const { filteredSettingContacts, allContacts } = useMemo(() => {
    void wasmReady;
    return filterWalletContacts(settingContacts, accounts);
  }, [settingContacts, accounts, wasmReady]);

  useEffect(() => {
    void serializeContactMutation(async () => {
      const store = useWalletStore.getState();
      if (!store.settings) {
        failedPrune = null;
        return;
      }
      const liveContacts = store.settings.contacts ?? [];
      const { filteredSettingContacts: liveFiltered } = filterWalletContacts(liveContacts, store.accounts);
      if (
        failedPrune &&
        failedPrune.contacts === liveContacts &&
        failedPrune.accounts === store.accounts &&
        failedPrune.filteredLength === liveFiltered.length
      ) {
        return;
      }
      if (liveFiltered.length !== liveContacts.length) {
        try {
          await Promise.resolve(updateSettings({ contacts: liveFiltered }));
          failedPrune = null;
        } catch {
          failedPrune = { contacts: liveContacts, accounts: store.accounts, filteredLength: liveFiltered.length };
        }
      } else {
        failedPrune = null;
      }
    });
  }, [filteredSettingContacts, settingContacts.length, updateSettings]);

  return { contacts: filteredSettingContacts, allContacts };
}
