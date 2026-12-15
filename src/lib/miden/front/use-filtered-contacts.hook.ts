import { useEffect, useMemo } from 'react';

import { accountContactsFrom, filterWalletContacts } from 'lib/miden/transaction/recipient';
import type { WalletContact } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

import { useMidenContext } from './client';
import { useAllAccounts, useSettings } from './ready';
import { useSdkWasmReady } from './use-sdk-wasm-ready';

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
    const store = useWalletStore.getState();
    if (store.settings) {
      const liveContacts = store.settings.contacts ?? [];
      const { filteredSettingContacts: liveFiltered } = filterWalletContacts(liveContacts, store.accounts);
      if (liveFiltered.length !== liveContacts.length) {
        void Promise.resolve(updateSettings({ contacts: liveFiltered })).catch(() => undefined);
      }
      return;
    }

    if (filteredSettingContacts.length !== settingContacts.length) {
      void Promise.resolve(updateSettings({ contacts: filteredSettingContacts })).catch(() => undefined);
    }
  }, [filteredSettingContacts, settingContacts.length, updateSettings]);

  return { contacts: filteredSettingContacts, allContacts };
}
